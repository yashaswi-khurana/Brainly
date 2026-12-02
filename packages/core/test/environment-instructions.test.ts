import { describe, expect } from "bun:test"
import os from "os"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EnvironmentBriefing } from "@opencode/core/environment/briefing"
import { ProjectEnvironment } from "@opencode/core/environment/manifest"
import { Flag } from "@opencode/core/flag"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Manifest } from "@opencode/schema/environment"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"

const directory = AbsolutePath.make("/project")
const projectDirectory = AbsolutePath.make("/project")
const temporary = os.tmpdir()

const decode = (input: unknown) => Schema.decodeUnknownSync(Manifest)(input, { onExcessProperty: "ignore" })

const manifest = decode({
  schemaVersion: 1,
  isolation: { provider: "sandbox", network: "restricted", allow: ["registry.npmjs.org"], filesystem: "project" },
  toolchain: { runtime: "bun", packageManager: "bun", versions: { node: "22.0.0" } },
  commands: {
    install: "bun install",
    build: "bun run build",
    test: "bun test",
    lint: "bun run lint",
    typecheck: "bun run typecheck",
    dev: "bun run dev",
  },
  capabilities: { skills: ["unit-tests", "effect"], plugins: ["@acme/plugin"], mcp: ["docs"] },
  bootstrap: {
    verifiedAt: 1_700_000_000_000,
    checks: [{ command: "bun test", ok: true, durationMs: 1_250 }],
  },
})

const drift: ProjectEnvironment.Drift[] = [
  { field: "toolchain.packageManager", expected: "pnpm", actual: "bun" },
  { field: "commands.test", expected: "pnpm", actual: "npm" },
]

const report = (value: Manifest = manifest): ProjectEnvironment.Report => ({
  manifest: value,
  manifestPath: "/project/.opencode/environment.json",
  observed: {
    packageManager: "bun",
    lockfile: "/project/bun.lock",
    tools: { bun: "1.4.4", node: "22.0.0" },
    git: { branch: "main", commit: "abc1234" },
  },
  drift,
})

const layer = (input: { readonly flag: "on" | "off"; readonly read: () => Effect.Effect<ProjectEnvironment.Report> }) =>
  AppNodeBuilder.build(InstructionBuiltIns.node, [
    Location.node.replace(
      Layer.succeed(Location.Service, Location.Service.of(location({ directory }, { projectDirectory }))),
    ),
    Global.node.replace(Global.layerWith({ config: temporary, tmp: temporary })),
    Flag.node.replace(Flag.testLayer([], { app: { channel: input.flag === "on" ? "dev" : "latest" } })),
    ProjectEnvironment.node.replace(
      Layer.succeed(
        ProjectEnvironment.Service,
        ProjectEnvironment.Service.of({ read: input.read, markInitialized: () => Effect.void }),
      ),
    ),
  ])

const load = (value = report()) => loadIn(layer({ flag: "on", read: () => Effect.succeed(value) }))

const loadIn = (test: Layer.Layer<InstructionBuiltIns.Service>) =>
  Effect.gen(function* () {
    const builtins = yield* InstructionBuiltIns.Service
    return yield* readInitial(yield* builtins.load())
  }).pipe(Effect.provide(test))

const today = `<env>
  Working directory: ${directory}
  Workspace root folder: ${projectDirectory}
  Is directory a git repo: no
  Platform: ${process.platform}
  Prefer ${temporary} over generic system temporary directories such as /tmp; it is pre-created and approved for external access.
</env>`

describe("core/environment briefing", () => {
  testEffect(Layer.empty).effect("renders today's bytes exactly when the flag is off", () =>
    loadIn(layer({ flag: "off", read: () => Effect.succeed(report()) })).pipe(
      Effect.tap((loaded) =>
        Effect.sync(() => {
          expect(loaded.values["core/environment"]).toBe(today)
        }),
      ),
    ),
  )

  testEffect(Layer.empty).effect("appends every required section when a manifest exists", () =>
    load().pipe(
      Effect.tap((loaded) =>
        Effect.sync(() => {
          const text = loaded.values["core/environment"] as string
          expect(text).toContain("  Isolation: sandbox — commands and files run inside the workspace sandbox")
          expect(text).toContain("  Network: restricted (allowed: registry.npmjs.org); file access: project")
          expect(text).toContain("  Toolchain: runtime bun, package manager bun")
          expect(text).toContain("  Versions declared: node 22.0.0")
          expect(text).toContain("  Observed: package manager bun (/project/bun.lock), bun 1.4.4, node 22.0.0")
          expect(text).toContain("    toolchain.packageManager: declared pnpm, observed bun")
          expect(text).toContain("    commands.test: declared pnpm, observed npm")
          expect(text).toContain("    build: bun run build")
          expect(text).toContain("    test: bun test")
          expect(text).toContain("    dev: bun run dev")
          expect(text).toContain("  Capabilities: 2 skills, 1 plugin, 1 MCP server")
          expect(text).toContain("    Skills (2): effect, unit-tests")
          expect(text).toContain("    Plugins (1): @acme/plugin")
          expect(text).toContain("    MCP servers (1): docs")
          expect(text).toContain("  Bootstrap: verified at 2023-11-14T22:13:20.000Z (1 check)")
          expect(text.split("<env>")[1].split("</env>")[0].length).toBeLessThanOrEqual(EnvironmentBriefing.BUDGET)
        }),
      ),
    ),
  )

  testEffect(Layer.empty).effect("states that local isolation is logical only", () =>
    load(
      report(
        decode({
          schemaVersion: 1,
          isolation: { provider: "local", network: "open", filesystem: "location" },
        }),
      ),
    ).pipe(
      Effect.tap((loaded) =>
        Effect.sync(() => {
          const text = loaded.values["core/environment"] as string
          expect(text).toContain(
            "  Isolation: local — logical only: config, data scoping and permissions are separated; processes and network are not",
          )
          expect(text).toContain("  Network: open (declared; not enforced by logical isolation); file access: location")
        }),
      ),
    ),
  )

  testEffect(Layer.empty).effect("emits only changed fields in a delta", () => {
    let current = report()
    const source = () => Effect.succeed(current)
    return Effect.gen(function* () {
      const builtins = yield* InstructionBuiltIns.Service
      const initial = yield* readInitial(yield* builtins.load())
      current = report(
        decode({
          ...manifest,
          commands: { ...manifest.commands, test: "bun test --watch" },
          capabilities: { skills: ["effect"], plugins: [], mcp: [] },
        }),
      )
      const refreshed = yield* readUpdate(yield* builtins.load(), initial)
      expect(refreshed.changed).toBe(true)
      expect(refreshed.text).toBe(
        [
          "The environment you are running in is now:",
          "<env>",
          "    test: bun test --watch",
          "  Capabilities: 1 skill, 0 plugins, 0 MCP servers",
          "    Skills (1): effect",
          "  Removed: test: bun test",
          "  Removed: Capabilities: 2 skills, 1 plugin, 1 MCP server",
          "  Removed: Skills (2): effect, unit-tests",
          "  Removed: Plugins (1): @acme/plugin",
          "  Removed: MCP servers (1): docs",
          "</env>",
        ].join("\n"),
      )
      expect(refreshed.text).not.toContain("    build: bun run build")
      expect(refreshed.text).not.toContain("Working directory")
    }).pipe(Effect.provide(layer({ flag: "on", read: source })))
  })

  testEffect(Layer.empty).effect("caps a long briefing below the budget", () =>
    load(
      report(
        decode({
          ...manifest,
          toolchain: {
            ...manifest.toolchain,
            versions: Object.fromEntries(
              Array.from({ length: 400 }, (_, index) => [
                `tool-${String(index).padStart(3, "0")}-with-a-long-name`,
                "1.2.3",
              ]),
            ),
          },
        }),
      ),
    ).pipe(
      Effect.tap((loaded) =>
        Effect.sync(() => {
          const text = loaded.values["core/environment"] as string
          const block = text.split("<env>")[1].split("</env>")[0]
          expect(block.length).toBeLessThanOrEqual(EnvironmentBriefing.BUDGET)
          expect(block).toContain("briefing truncated")
          expect(block).toContain("Working directory")
        }),
      ),
    ),
  )
})
