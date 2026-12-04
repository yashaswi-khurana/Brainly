import { describe, expect, test } from "bun:test"
import { NodeServices } from "@effect/platform-node"
import { Console, Effect, Stdio } from "effect"
import { Commands } from "../../src/commands/commands"
import { Runtime } from "../../src/framework/runtime"
import { OPENCODE_VERSION } from "../../src/version"

async function parseArgs(args: ReadonlyArray<string>) {
  const ran: Array<string> = []
  const load = (name: string) => async () => ({
    default: () =>
      Effect.sync(() => {
        ran.push(name)
      }),
  })
  const harness = Commands.commands.harness.commands
  const specs = [
    { spec: harness.status.spec, load: load("status") },
    { spec: harness.revisions.spec, load: load("revisions") },
    { spec: harness.show.spec, load: load("show") },
    { spec: harness.diff.spec, load: load("diff") },
    { spec: harness.rollback.spec, load: load("rollback") },
    { spec: harness.mode.spec, load: load("mode") },
    { spec: harness.run.spec, load: load("run") },
  ]
  await Effect.runPromise(
    Runtime.run(Commands, specs, { version: "test" }).pipe(
      Effect.provideService(Console.Console, Object.assign(Object.create(console), { log: () => {}, error: () => {} })),
      Effect.provide(Stdio.layerTest({ args: Effect.succeed(["harness", ...args]) })),
      Effect.provide(NodeServices.layer),
    ),
  )
  return ran
}

describe("harness CLI spec parsing", () => {
  test("parses status, revisions, show, diff, rollback, mode, and run", async () => {
    expect(await parseArgs(["status"])).toEqual(["status"])
    expect(await parseArgs(["revisions"])).toEqual(["revisions"])
    expect(await parseArgs(["show", "rev_000001"])).toEqual(["show"])
    expect(await parseArgs(["diff", "rev_000001", "rev_000002"])).toEqual(["diff"])
    expect(await parseArgs(["rollback", "rev_000001", "--yes"])).toEqual(["rollback"])
    expect(await parseArgs(["mode"])).toEqual(["mode"])
    expect(await parseArgs(["mode", "probe"])).toEqual(["mode"])
    expect(await parseArgs(["run", "--session", "ses_123"])).toEqual(["run"])
  })

  test("rejects invalid mode values", async () => {
    await expect(parseArgs(["mode", "auto"])).rejects.toBeDefined()
  })
})

describe("harness CLI handlers via SDK", () => {
  test("executes status, revisions, show, diff, rollback, mode, and run against HTTP API", async () => {
    let active: string | undefined = "rev_000001"
    let mode: "off" | "suggest" | "probe" = "suggest"
    const revisions = [
      {
        id: "rev_000001",
        createdAt: 1_700_000_000_000,
        adopted: true,
        why: "Initial baseline",
        components: { tool_guidance: 1 },
      },
      {
        id: "rev_000002",
        parent: "rev_000001",
        createdAt: 1_700_000_010_000,
        adopted: false,
        components: { tool_guidance: 2 },
      },
    ]
    const texts: Record<string, Record<string, string>> = {
      rev_000001: { tool_guidance: "Read file before editing.\n" },
      rev_000002: { tool_guidance: "Read target lines before editing.\n" },
    }

    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url)
        if (url.pathname === "/api/info") {
          return Response.json({ version: OPENCODE_VERSION })
        }
        if (url.pathname === "/api/experimental/harness/status") {
          return Response.json({
            location: { directory: process.cwd() },
            data: { status: "verified", revisionID: active },
          })
        }
        if (url.pathname === "/api/experimental/harness/revisions") {
          return Response.json({
            location: { directory: process.cwd() },
            data: { active, revisions, texts },
          })
        }
        if (url.pathname === "/api/experimental/harness/rollback" && req.method === "POST") {
          const body = (await req.json()) as { id: string }
          const prev = active
          active = body.id
          return Response.json({
            location: { directory: process.cwd() },
            data: { revision: revisions.find((r) => r.id === body.id), previousRevisionID: prev },
          })
        }
        if (url.pathname === "/api/experimental/harness/mode") {
          if (req.method === "POST") {
            const body = (await req.json()) as { mode: "off" | "suggest" | "probe" }
            mode = body.mode
          }
          return Response.json({
            location: { directory: process.cwd() },
            data: { mode, budgets: { maxProbes: 1, maxTokens: 50_000, maxDurationMs: 60_000 } },
          })
        }
        if (url.pathname === "/api/experimental/harness/improve" && req.method === "POST") {
          return Response.json({
            location: { directory: process.cwd() },
            data: {
              revision: revisions[1],
              changedComponents: ["tool_guidance"],
              diff: "--- tool_guidance.md\n+++ tool_guidance.md\n@@ -1 +1 @@\n-Read file before editing.\n+Read target lines before editing.",
              adopted: false,
              probed: false,
              tokens: 120,
              durationMs: 10,
            },
          })
        }
        return new Response("Not found", { status: 404 })
      },
    })

    const runCli = async (args: ReadonlyArray<string>) => {
      const specs = Runtime.handlers(Commands.commands.harness, {
        status: () => import("../../src/commands/handlers/harness/status"),
        revisions: () => import("../../src/commands/handlers/harness/revisions"),
        show: () => import("../../src/commands/handlers/harness/show"),
        diff: () => import("../../src/commands/handlers/harness/diff"),
        rollback: () => import("../../src/commands/handlers/harness/rollback"),
        mode: () => import("../../src/commands/handlers/harness/mode"),
        run: () => import("../../src/commands/handlers/harness/run"),
      })
      const chunks: string[] = []
      const originalWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
        return true
      }) as typeof process.stdout.write
      try {
        await Effect.runPromise(
          Runtime.run(Commands, specs, { version: "test" }).pipe(
            Effect.provideService(
              Console.Console,
              Object.assign(Object.create(console), { log: () => {}, error: () => {} }),
            ),
            Effect.provide(Stdio.layerTest({ args: Effect.succeed(["harness", "--server", server.url.origin, ...args]) })),
            Effect.provide(NodeServices.layer),
          ),
        )
      } finally {
        process.stdout.write = originalWrite
      }
      return chunks.join("")
    }

    try {
      const statusOut = await runCli(["status"])
      expect(statusOut).toContain("Status: verified")

      const revisionsOut = await runCli(["revisions"])
      expect(revisionsOut).toContain("* rev_000001")
      expect(revisionsOut).toContain("rev_000002")

      const showOut = await runCli(["show", "rev_000002"])
      expect(showOut).toContain("Revision: rev_000002")
      expect(showOut).toContain("Read target lines before editing.")

      const diffOut = await runCli(["diff", "rev_000001", "rev_000002"])
      expect(diffOut).toContain("--- rev_000001/tool_guidance.md")
      expect(diffOut).toContain("+++ rev_000002/tool_guidance.md")
      expect(diffOut).toContain("-Read file before editing.")
      expect(diffOut).toContain("+Read target lines before editing.")

      const rollbackOut = await runCli(["rollback", "rev_000002", "--yes"])
      expect(rollbackOut).toContain("Rolled back to rev_000002 (previous: rev_000001)")

      const modeGetOut = await runCli(["mode"])
      expect(modeGetOut).toContain("Mode: suggest")

      const modeSetOut = await runCli(["mode", "probe"])
      expect(modeSetOut).toContain("Harness mode set to probe")

      const runOut = await runCli(["run", "--session", "ses_123"])
      expect(runOut).toContain("Candidate revision: rev_000002")
      expect(runOut).toContain("does not adopt")
    } finally {
      server.stop(true)
    }
  })
})
