import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Fiber, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Form } from "@opencode/core/form"
import { HarnessBootstrap } from "@opencode/core/harness/bootstrap"
import { HarnessStore } from "@opencode/core/harness/store"
import { Location } from "@opencode/core/location"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Credential } from "@opencode/core/credential"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

function makeLayer(
  root: string,
  runnerImpl: HarnessBootstrap.RunnerInterface,
  projectID = Project.ID.make("proj_bootstrap_test"),
) {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: projectID, directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Agent.node, Database.node, HarnessBootstrap.node, HarnessStore.node, Form.node, Project.node]),
      [
      Global.node.replace(
        Global.layerWith({
          config: path.join(root, "config"),
          home: path.join(root, "home"),
          data: path.join(root, "data"),
          cache: path.join(root, "cache"),
          tmp: path.join(root, "tmp"),
        }),
      ),
      Location.node.replace(Layer.succeed(Location.Service, loc)),
      HarnessBootstrap.Runner.node.replace(Layer.succeed(HarnessBootstrap.Runner, runnerImpl)),
      Credential.node.replace(emptyCredentialNode),
      WellKnown.node.replace(emptyWellknownNode),
    ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "harness,project_overlay"))),
    Watcher.testLayer,
  )
}

async function setupRepo(root: string) {
  const repoDir = path.join(root, "repo")
  await fsPromises.mkdir(repoDir, { recursive: true })
  await fsPromises.writeFile(path.join(repoDir, "bun.lock"), "{}\n")
  return repoDir
}

const validManifest = (testCommand: string) => ({
  schemaVersion: 1,
  isolation: { provider: "local", network: "open", filesystem: "location" },
  toolchain: { runtime: "bun", packageManager: "bun" },
  commands: { test: testCommand },
})

describe("HarnessBootstrap", () => {
  it.live(
    "registers the environment-engineer builtin subagent",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const agent = yield* Effect.gen(function* () {
        const agents = yield* Agent.Service
        yield* AgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
        return yield* agents.get(Agent.ID.make("environment-engineer"))
      }).pipe(Effect.provide(makeLayer(tmp.path, { run: () => Effect.void })))

      expect(agent?.mode).toBe("subagent")
      expect(agent?.name).toBe(Agent.Name.make("Environment Engineer"))
    }),
  )

  it.live(
    "blocks adoption when a declared command fails and cleans up staging",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupRepo(tmp.path))
      let capturedStaging = ""
      let capturedPrompt = ""

      const runner: HarnessBootstrap.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedStaging = input.stagingDir
            capturedPrompt = input.prompt
            await fsPromises.writeFile(
              path.join(input.stagingDir, "environment.json"),
              JSON.stringify(validManifest("exit 1"), null, 2),
            )
          }),
      }

      const result = yield* Effect.gen(function* () {
        const svc = yield* HarnessBootstrap.Service
        const store = yield* HarnessStore.Service
        const before = yield* svc.status()
        const report = yield* svc.bootstrap()
        const active = yield* store.active()
        return { before, report, active }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(result.before.status).toBe("uninitialized")
      expect(capturedStaging.startsWith(repoDir)).toBe(false)
      expect(capturedPrompt).toContain("packageManager: bun")
      expect(result.report.status).toBe("failed")
      expect(result.report.checks).toHaveLength(1)
      expect(result.report.checks?.[0]?.ok).toBe(false)
      expect(result.active).toBeUndefined()
      expect(fs.existsSync(capturedStaging)).toBe(false)
      expect(fs.existsSync(path.join(repoDir, ".opencode", "environment.json"))).toBe(false)
    }),
  )

  it.live(
    "deletes staging and writes nothing when Form approval is rejected",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupRepo(tmp.path))
      let capturedStaging = ""

      const runner: HarnessBootstrap.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedStaging = input.stagingDir
            await fsPromises.writeFile(
              path.join(input.stagingDir, "environment.json"),
              JSON.stringify(validManifest("echo ok"), null, 2),
            )
            await fsPromises.writeFile(path.join(input.stagingDir, "system_prompt.md"), "Follow repo rules.")
          }),
      }

      const result = yield* Effect.gen(function* () {
        const svc = yield* HarnessBootstrap.Service
        const form = yield* Form.Service
        const store = yield* HarnessStore.Service
        const fiber = yield* svc.bootstrap().pipe(Effect.forkChild({ startImmediately: true }))

        let pending: Form.Info | undefined
        for (let i = 0; i < 50; i++) {
          const list = yield* form.list({ sessionID: "global" })
          pending = list.find((item) => item.title === "Approve environment bootstrap")
          if (pending) break
          yield* Effect.sleep("10 millis")
        }
        expect(pending).toBeDefined()
        expect(pending?.fields[0]?.description).toContain(".opencode/environment.json")
        expect(pending?.fields[0]?.description).toContain("Follow repo rules.")

        yield* form.reply({ id: pending!.id, answer: { approve: false } })
        const report = yield* Fiber.join(fiber)
        return { report, active: yield* store.active(), status: yield* svc.status() }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(result.report.status).toBe("uninitialized")
      expect(result.status.status).toBe("uninitialized")
      expect(result.active).toBeUndefined()
      expect(fs.existsSync(capturedStaging)).toBe(false)
      expect(fs.existsSync(path.join(repoDir, ".opencode", "environment.json"))).toBe(false)
    }),
  )

  it.live(
    "writes manifest, activates revision 0, materializes skills, and is idempotent on approval",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupRepo(tmp.path))
      let runCount = 0

      const runner: HarnessBootstrap.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            runCount += 1
            await fsPromises.writeFile(
              path.join(input.stagingDir, "environment.json"),
              JSON.stringify(validManifest("echo ok"), null, 2),
            )
            await fsPromises.writeFile(path.join(input.stagingDir, "guardrails.md"), "Always run bun typecheck.")
            await fsPromises.mkdir(path.join(input.stagingDir, "skills", "verify"), { recursive: true })
            await fsPromises.writeFile(
              path.join(input.stagingDir, "skills", "verify", "SKILL.md"),
              "---\nname: verify\ndescription: Verify repo\n---\nRun checks.",
            )
          }),
      }

      const result = yield* Effect.gen(function* () {
        const svc = yield* HarnessBootstrap.Service
        const form = yield* Form.Service
        const store = yield* HarnessStore.Service
        const db = (yield* Database.Service).db
        yield* db
          .insert(ProjectTable)
          .values({
            id: Project.ID.make("proj_bootstrap_test"),
            worktree: AbsolutePath.make(repoDir),
            sandboxes: [],
          })
          .run()

        const fiber = yield* svc.bootstrap().pipe(Effect.forkChild({ startImmediately: true }))
        let pending: Form.Info | undefined
        for (let i = 0; i < 50; i++) {
          const list = yield* form.list({ sessionID: "global" })
          pending = list.find((item) => item.title === "Approve environment bootstrap")
          if (pending) break
          yield* Effect.sleep("10 millis")
        }
        expect(pending).toBeDefined()
        yield* form.reply({ id: pending!.id, answer: { approve: true } })

        const report = yield* Fiber.join(fiber)
        const idempotent = yield* svc.bootstrap()
        const active = yield* store.active()
        const rows = yield* db
          .select()
          .from(ProjectTable)
          .where(eq(ProjectTable.id, Project.ID.make("proj_bootstrap_test")))
          .all()
        return { report, idempotent, active, proj: rows[0], status: yield* svc.status() }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(runCount).toBe(1)
      expect(result.report.status).toBe("verified")
      expect(result.report.revisionID).toBe("rev_000001")
      expect(result.idempotent.status).toBe("verified")
      expect(result.status.status).toBe("verified")
      expect(result.active?.adopted).toBe(true)
      expect(result.proj?.time_initialized).toBeDefined()
      expect(fs.existsSync(path.join(repoDir, ".opencode", "environment.json"))).toBe(true)
      expect(
        fs.existsSync(
          path.join(tmp.path, "config", "project", "proj_bootstrap_test", "skills", "verify", "SKILL.md"),
        ),
      ).toBe(true)
    }),
  )
})
