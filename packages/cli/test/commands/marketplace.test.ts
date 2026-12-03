import { describe, expect, test } from "bun:test"
import path from "node:path"
import { NodeServices } from "@effect/platform-node"
import { Console, Effect, Stdio } from "effect"
import { Commands } from "../../src/commands/commands"
import { Runtime } from "../../src/framework/runtime"
import {
  formatInstallEntry,
  formatInstalledList,
  formatMarketplaceError,
  formatPreview,
  formatSearchResults,
  formatSourcesList,
} from "../../src/commands/handlers/marketplace/common"
import { isolatedEnv } from "../fixture/environment"
import { tmpdir } from "../fixture/tmpdir"

async function parseArgs(args: ReadonlyArray<string>) {
  const ran: Array<string> = []
  const load = (name: string) => async () => ({
    default: () =>
      Effect.sync(() => {
        ran.push(name)
      }),
  })
  const market = Commands.commands.marketplace.commands
  const specs = [
    { spec: market.search.spec, load: load("search") },
    { spec: market.install.spec, load: load("install") },
    { spec: market.remove.spec, load: load("remove") },
    { spec: market.list.spec, load: load("list") },
    { spec: market.sources.spec, load: load("sources") },
    { spec: market.source.commands.add.spec, load: load("source.add") },
    { spec: market.source.commands.remove.spec, load: load("source.remove") },
  ]
  await Effect.runPromise(
    Runtime.run(Commands, specs, { version: "test" }).pipe(
      Effect.provideService(Console.Console, Object.assign(Object.create(console), { log: () => {}, error: () => {} })),
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(["marketplace", ...args]) })),
      Effect.provide(NodeServices.layer),
    ),
  )
  return ran
}

describe("marketplace CLI spec parsing", () => {
  test("parses search, install, remove, list, sources, and source subcommands", async () => {
    expect(await parseArgs(["search", "alpha", "--type", "skill", "--json"])).toEqual(["search"])
    expect(await parseArgs(["install", "alpha-skill", "--version", "1.0.0", "--global", "--yes"])).toEqual(["install"])
    expect(await parseArgs(["remove", "alpha-skill", "--global", "--yes"])).toEqual(["remove"])
    expect(await parseArgs(["list", "--global", "--json"])).toEqual(["list"])
    expect(await parseArgs(["sources", "--json"])).toEqual(["sources"])
    expect(await parseArgs(["source", "add", "https://example.com/index.json"])).toEqual(["source.add"])
    expect(await parseArgs(["source", "remove", "./local/index.json"])).toEqual(["source.remove"])
  })

  test("rejects invalid --type values", async () => {
    await expect(parseArgs(["search", "alpha", "--type", "invalid"])).rejects.toBeDefined()
  })
})

describe("marketplace CLI formatting", () => {
  test("renders permission preview with commands, hosts, env names, and files", () => {
    const rendered = formatPreview(
      {
        id: "demo-mcp",
        type: "mcp",
        name: "Demo MCP",
        description: "Demo server",
        version: "1.2.0",
        command: ["npx", "-y", "@example/demo"],
        urlHost: "api.example.com",
        env: ["API_KEY"],
        files: ["SKILL.md"],
        permissions: {
          commands: ["node"],
          network: ["cdn.example.com"],
          env: ["TOKEN_NAME"],
          filesystem: [".opencode/skills/demo"],
        },
        riskSummary: "Runs local command",
      },
      "project",
    )

    expect(rendered).toContain("Item: demo-mcp@1.2.0 (mcp, scope: project)")
    expect(rendered).toContain("commands: node, npx -y @example/demo")
    expect(rendered).toContain("hosts: api.example.com, cdn.example.com")
    expect(rendered).toContain("env: TOKEN_NAME, API_KEY")
    expect(rendered).toContain("files: SKILL.md, .opencode/skills/demo")
    expect(rendered).toContain("Risk: Runs local command")
  })

  test("formats search results, installed entries, sources, and errors", () => {
    expect(formatSearchResults([])).toBe("No marketplace items found.")
    expect(
      formatSearchResults([
        {
          id: "alpha",
          type: "skill",
          name: "Alpha",
          description: "Alpha skill",
          version: "1.0.0",
          source: { type: "local", path: "./alpha" },
          integrity: "sha256:" + "0".repeat(64),
        },
      ]),
    ).toContain("alpha  skill  1.0.0  Alpha skill")

    const lockText = formatInstallEntry({
      id: "alpha",
      version: "1.0.0",
      type: "skill",
      integrity: "sha256:" + "0".repeat(64),
      scope: "project",
      installedAt: 1700000000000,
      source: { type: "local", path: "./alpha" },
    })
    expect(lockText).toContain("Installed alpha@1.0.0 (skill)")
    expect(lockText).toContain("scope: project")

    expect(formatInstalledList([])).toBe("No marketplace items installed.")
    expect(
      formatSourcesList([
        { type: "bundled" },
        { type: "local" },
        { type: "http", url: "https://example.com/index.json" },
        { type: "git", repository: "https://github.com/example/repo", ref: "main" },
      ]),
    ).toBe(
      [
        "bundled",
        "local",
        "http  https://example.com/index.json",
        "git   https://github.com/example/repo#main",
      ].join("\n"),
    )
    expect(formatMarketplaceError(new Error("boom"))).toBe("boom")
  })
})

describe("marketplace CLI subprocess", () => {
  async function runCli(args: string[], options: { cwd: string; home: string }) {
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        "--preload",
        "@opentui/solid/preload",
        path.join(import.meta.dir, "../../src/index.ts"),
        ...args,
      ],
      {
        cwd: options.cwd,
        env: isolatedEnv(options.home),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, exitCode }
  }

  test("handles search --json, install preview + non-interactive refusal, install --yes, and invalid usage exit code 2", async () => {
    await using root = await tmpdir()
    await using home = await tmpdir()

    const item = {
      id: "alpha-skill",
      type: "skill",
      name: "Alpha",
      description: "Demo skill",
      version: "1.0.0",
      source: { type: "local", path: "./alpha" },
      integrity: "sha256:" + "a".repeat(64),
      files: ["SKILL.md"],
    }
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/api/info") {
          return Response.json({ version: "local", commit: "test" })
        }
        if (url.pathname === "/api/experimental/marketplace/search") {
          return Response.json({ location: { directory: root.path }, data: [item] })
        }
        if (url.pathname === "/api/experimental/marketplace/preview/alpha-skill") {
          return Response.json({
            location: { directory: root.path },
            data: {
              id: item.id,
              type: item.type,
              name: item.name,
              description: item.description,
              version: item.version,
              files: ["SKILL.md"],
              permissions: { env: ["DEMO_TOKEN"] },
            },
          })
        }
        if (url.pathname === "/api/experimental/marketplace/install") {
          return Response.json({
            location: { directory: root.path },
            data: {
              id: item.id,
              version: item.version,
              type: item.type,
              integrity: item.integrity,
              scope: "project",
              installedAt: 1700000000000,
              source: item.source,
            },
          })
        }
        return new Response("Not Found", { status: 404 })
      },
    })

    try {
      const base = `http://127.0.0.1:${server.port}`

      const searchJson = await runCli(["marketplace", "search", "alpha", "--json", "--server", base], {
        cwd: root.path,
        home: home.path,
      })
      expect({ exitCode: searchJson.exitCode, stderr: searchJson.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(JSON.parse(searchJson.stdout)).toEqual([item])

      const refused = await runCli(["marketplace", "install", "alpha-skill", "--server", base], {
        cwd: root.path,
        home: home.path,
      })
      expect(refused.exitCode).toBe(2)
      expect(refused.stdout).toContain("Item: alpha-skill@1.0.0 (skill, scope: project)")
      expect(refused.stdout).toContain("env: DEMO_TOKEN")
      expect(refused.stderr).toContain("--yes")

      const installed = await runCli(["marketplace", "install", "alpha-skill", "--yes", "--server", base], {
        cwd: root.path,
        home: home.path,
      })
      expect(installed.exitCode).toBe(0)
      expect(installed.stdout).toContain("Installed alpha-skill@1.0.0 (skill)")

      const badFlag = await runCli(["marketplace", "search", "alpha", "--type", "invalid"], {
        cwd: root.path,
        home: home.path,
      })
      expect(badFlag.exitCode).toBe(1)

      const sourceAdd = await runCli(["marketplace", "source", "add", "https://example.com/index.json"], {
        cwd: root.path,
        home: home.path,
      })
      expect(sourceAdd.exitCode).toBe(1)
    } finally {
      server.stop(true)
    }
  }, 15_000)
})
