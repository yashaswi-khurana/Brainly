import { describe, expect } from "bun:test"
import { posix } from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentBriefing } from "@opencode/core/environment/briefing"
import { ProjectEnvironment } from "@opencode/core/environment/manifest"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { EnvironmentTool } from "@opencode/core/tool/plugin/environment"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Manifest } from "@opencode/schema/environment"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolDefinitions, toolIdentity, toolNodeReplacements } from "./lib/tool"

const directory = AbsolutePath.make("/project")
const bytes = (value: string) => new TextEncoder().encode(value)
const sessionID = Session.ID.make("ses_environment_tool_test")

const toolNode = makeLocationNode({
  name: "test/environment-tool-plugin",
  layer: Layer.effectDiscard(registerToolPlugin(EnvironmentTool.Plugin)),
  deps: [EnvironmentBriefing.node, Flag.node, Tool.node],
})

const decode = (input: unknown) => Schema.decodeUnknownSync(Manifest)(input, { onExcessProperty: "ignore" })

const manifest = decode({
  schemaVersion: 1,
  isolation: { provider: "local", network: "open", filesystem: "location" },
  toolchain: { runtime: "node", packageManager: "pnpm", versions: { bun: "1.0.0" } },
  commands: { build: "bun run build", test: "bun test", typecheck: "bun run typecheck" },
  capabilities: { skills: ["unit-tests", "effect"], plugins: ["@acme/plugin"], mcp: ["docs"] },
  bootstrap: {
    verifiedAt: 1_700_000_000_000,
    checks: [{ command: "bun test", ok: true, durationMs: 1_200 }],
  },
})

const project = Layer.succeed(
  Project.Service,
  Project.Service.of({
    list: () => Effect.succeed([]),
    update: () => Effect.die("unused Project.update"),
    activate: () => Effect.void,
    markInitialized: () => Effect.void,
    resolve: () => Effect.die("unused Project.resolve"),
    sweep: () => Effect.void,
  }),
)

const layer = (memory: Environment.Interface, channel: "dev" | "latest") =>
  AppNodeBuilder.build(LayerNode.group([Tool.node, toolNode, ProjectEnvironment.node]), [
    ...toolNodeReplacements(),
    Flag.node.replace(Flag.testLayer([], { app: { channel } })),
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
    Environment.node.replace(Layer.succeed(Environment.Service, memory)),
    Project.node.replace(project),
  ])

const environment = () =>
  Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true, path: posix })

const registry = (memory: Environment.Interface, channel: "dev" | "latest" = "dev") =>
  Layer.build(layer(memory, channel)).pipe(Effect.map((context) => Context.get(context, Tool.Service)))

const call = (tools: Tool.Interface, input: { section?: EnvironmentBriefing.Section }) =>
  executeTool(tools, {
    sessionID,
    ...toolIdentity,
    call: { type: "tool-call", id: "call-environment", name: EnvironmentTool.name, input },
  })

describe("EnvironmentTool", () => {
  testEffect(Layer.empty).effect("is absent when the project environment flag is off", () => {
    const memory = environment()
    return Effect.gen(function* () {
      const tools = yield* registry(memory, "latest")
      const names = (yield* toolDefinitions(tools)).map((definition) => definition.name)
      expect(names).not.toContain(EnvironmentTool.name)
    })
  })

  testEffect(Layer.empty).effect("returns the whole report and each section", () => {
    const memory = environment()
    return Effect.gen(function* () {
      yield* memory.files.mkdir("/project/.opencode")
      yield* memory.files.write("/project/bun.lock", bytes(""))
      yield* memory.files.write("/project/.opencode/environment.json", bytes(JSON.stringify(manifest)))
      const tools = yield* registry(memory)
      const snapshot = yield* tools.snapshot()
      expect(snapshot.codeModeCatalog?.tools).toMatchObject([{ type: "tool", name: EnvironmentTool.name }])

      const drift = [
        { field: "commands.build", expected: "pnpm", actual: "bun" },
        { field: "commands.test", expected: "pnpm", actual: "bun" },
        { field: "commands.typecheck", expected: "pnpm", actual: "bun" },
        { field: "toolchain.packageManager", expected: "pnpm", actual: "bun" },
        { field: "toolchain.runtime", expected: "node", actual: "bun" },
      ]

      expect(yield* call(tools, {})).toMatchObject({
        status: "completed",
        output: {
          section: null,
          manifest: "/project/.opencode/environment.json",
          isolation: {
            provider: "local",
            network: "open",
            filesystem: "location",
            allow: [],
          },
          commands: { build: "bun run build", test: "bun test", typecheck: "bun run typecheck" },
          capabilities: {
            skills: ["effect", "unit-tests"],
            plugins: ["@acme/plugin"],
            mcp: ["docs"],
          },
          bootstrap: { verified: true, verifiedAt: 1_700_000_000_000, checks: 1 },
          drift,
        },
      })

      expect(yield* call(tools, { section: "drift" })).toMatchObject({
        status: "completed",
        output: { section: "drift", drift },
      })
      expect(yield* call(tools, { section: "commands" })).toMatchObject({
        status: "completed",
        output: {
          section: "commands",
          commands: { build: "bun run build", test: "bun test", typecheck: "bun run typecheck" },
        },
      })
      expect(yield* call(tools, { section: "capabilities" })).toMatchObject({
        status: "completed",
        output: {
          section: "capabilities",
          capabilities: { skills: ["effect", "unit-tests"], plugins: ["@acme/plugin"], mcp: ["docs"] },
        },
      })
      expect(yield* call(tools, { section: "isolation" })).toMatchObject({
        status: "completed",
        output: { section: "isolation", isolation: { provider: "local", network: "open" } },
      })
      expect(yield* call(tools, { section: "toolchain" })).toMatchObject({
        status: "completed",
        output: {
          section: "toolchain",
          toolchain: { runtime: "node", packageManager: "pnpm", versions: { bun: "1.0.0" } },
        },
      })
    })
  })

  testEffect(Layer.empty).effect("explains when no manifest exists", () => {
    const memory = environment()
    return Effect.gen(function* () {
      const tools = yield* registry(memory)
      expect(yield* call(tools, {})).toMatchObject({
        status: "completed",
        output: { section: null, manifest: null },
        content: [{ type: "text", text: "No project environment manifest was found." }],
      })
    })
  })
})
