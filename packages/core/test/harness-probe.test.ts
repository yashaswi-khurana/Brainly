import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Harness } from "@opencode/core/harness/index"
import { HarnessProbe } from "@opencode/core/harness/probe"
import { HarnessStore } from "@opencode/core/harness/store"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { initRepo } from "./fixture/git"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function makeLayer(
  root: string,
  runnerImpl: HarnessProbe.RunnerInterface,
  flags = "harness,harness_probe",
) {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_probe_test"), directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Harness.node, HarnessProbe.node, HarnessStore.node]), [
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
      HarnessProbe.Runner.node.replace(Layer.succeed(HarnessProbe.Runner, runnerImpl)),
      Credential.node.replace(emptyCredentialNode),
      WellKnown.node.replace(emptyWellknownNode),
    ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags))),
    Watcher.testLayer,
  )
}

async function setupGitRepo(
  root: string,
  harnessConfig: { mode: "off" | "suggest" | "probe"; maxProbes: number },
) {
  const repoDir = path.join(root, "repo")
  await initRepo(repoDir)
  await fsPromises.mkdir(path.join(repoDir, ".opencode"), { recursive: true })
  await fsPromises.writeFile(
    path.join(repoDir, ".opencode", "environment.json"),
    JSON.stringify({
      schemaVersion: 1,
      isolation: { provider: "local", network: "open", filesystem: "location" },
      commands: { test: "echo test-ok", typecheck: "echo typecheck-ok" },
    }),
  )
  await fsPromises.writeFile(
    path.join(repoDir, "opencode.json"),
    JSON.stringify({
      harness: {
        mode: harnessConfig.mode,
        budgets: { maxProbes: harnessConfig.maxProbes, maxTokens: 10_000, maxDurationMs: 30_000 },
      },
    }),
  )
  await fsPromises.writeFile(path.join(repoDir, "app.ts"), "export const x = 1\n")
  const proc = Bun.spawnSync(["git", "add", "."], { cwd: repoDir })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
  const commit = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], {
    cwd: repoDir,
  })
  if (commit.exitCode !== 0) throw new Error(commit.stderr.toString())
  return repoDir
}

function worktreeCount(repoDir: string) {
  const proc = Bun.spawnSync(["git", "worktree", "list", "--porcelain"], { cwd: repoDir })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
  return proc.stdout
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length
}

describe("HarnessProbe", () => {
  it.live(
    "runs probe in isolated worktree and overlay, collects Evidence only, and cleans up on success",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupGitRepo(tmp.path, { mode: "probe", maxProbes: 2 }))
      let capturedWorktree = ""
      let capturedOverlay = ""

      const runner: HarnessProbe.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedWorktree = input.worktreeDir
            capturedOverlay = input.overlayDir
            // Materialized candidate skill must exist in isolated overlay, not shared overlay.
            expect(fs.existsSync(path.join(input.overlayDir, "skills", "probe-skill", "SKILL.md"))).toBe(true)
            await fsPromises.writeFile(path.join(input.worktreeDir, "app.ts"), "export const x = 2\nexport const y = 3\n")
            return { tokens: 350, steps: 3, toolErrors: 0, durationMs: 25 }
          }),
      }

      const result = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service

        const candidate = yield* store.create({
          components: { skills: 1 },
          files: {
            "skills/probe-skill/SKILL.md": "---\nname: probe-skill\ndescription: Probe\n---\nBody.",
          },
        })

        const evidence = yield* harness.probe({
          revisionID: candidate.id,
          instruction: "Update app.ts",
        })
        const afterCandidate = yield* store.get(candidate.id)
        const active = yield* store.active()
        return { evidence, afterCandidate, active }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(result.evidence.diffLines).toBeGreaterThan(0)
      expect(result.evidence.testsPassed).toBe(2)
      expect(result.evidence.testsFailed).toBe(0)
      expect(result.evidence.toolErrors).toBe(0)
      expect(result.evidence.steps).toBe(3)
      expect(result.evidence.tokens).toBe(350)
      // Never adopts or activates, never touches shared overlay, never commits to main repo.
      expect(result.afterCandidate?.adopted).toBe(false)
      expect(result.active).toBeUndefined()
      expect(
        fs.existsSync(path.join(tmp.path, "config", "project", "proj_probe_test", "skills", "probe-skill", "SKILL.md")),
      ).toBe(false)
      expect(fs.readFileSync(path.join(repoDir, "app.ts"), "utf8")).toBe("export const x = 1\n")
      // Cleaned up worktree and overlay.
      expect(fs.existsSync(capturedWorktree)).toBe(false)
      expect(fs.existsSync(capturedOverlay)).toBe(false)
      expect(worktreeCount(repoDir)).toBe(1)
    }),
  )

  it.live(
    "cleans up worktree and overlay on failure",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupGitRepo(tmp.path, { mode: "probe", maxProbes: 2 }))
      let capturedWorktree = ""
      let capturedOverlay = ""

      const failingRunner: HarnessProbe.RunnerInterface = {
        run: (input) =>
          Effect.gen(function* () {
            capturedWorktree = input.worktreeDir
            capturedOverlay = input.overlayDir
            return yield* new HarnessProbe.RunnerError({ message: "session exploded" })
          }),
      }

      const err = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        const candidate = yield* store.create({ components: { memory: 1 }, text: { memory: "Lesson" } })
        return yield* harness.probe({ revisionID: candidate.id, instruction: "Run" }).pipe(Effect.flip)
      }).pipe(Effect.provide(makeLayer(tmp.path, failingRunner)))

      expect(err._tag).toBe("HarnessProbe.RunnerError")
      expect(fs.existsSync(capturedWorktree)).toBe(false)
      expect(fs.existsSync(capturedOverlay)).toBe(false)
      expect(worktreeCount(repoDir)).toBe(1)
    }),
  )

  it.live(
    "cleans up worktree and overlay on interruption",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = yield* Effect.promise(() => setupGitRepo(tmp.path, { mode: "probe", maxProbes: 2 }))
      let capturedWorktree = ""
      let capturedOverlay = ""

      const started = yield* Deferred.make<void>()
      const hangingRunner: HarnessProbe.RunnerInterface = {
        run: (input) =>
          Effect.gen(function* () {
            capturedWorktree = input.worktreeDir
            capturedOverlay = input.overlayDir
            yield* Deferred.succeed(started, undefined)
            return yield* Effect.never
          }),
      }

      yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        const candidate = yield* store.create({ components: { memory: 1 }, text: { memory: "Lesson" } })
        const fiber = yield* harness
          .probe({ revisionID: candidate.id, instruction: "Run" })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(started)
        yield* Fiber.interrupt(fiber)
      }).pipe(Effect.provide(makeLayer(tmp.path, hangingRunner)))

      expect(capturedWorktree).not.toBe("")
      expect(fs.existsSync(capturedWorktree)).toBe(false)
      expect(fs.existsSync(capturedOverlay)).toBe(false)
      expect(worktreeCount(repoDir)).toBe(1)
    }),
  )

  it.live(
    "enforces suggest mode disallowance, harness_probe flag, and maxProbes",
    Effect.gen(function* () {
      const tmpSuggest = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      yield* Effect.promise(() => setupGitRepo(tmpSuggest.path, { mode: "suggest", maxProbes: 2 }))
      const suggestErr = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        const candidate = yield* store.create({ components: { memory: 1 }, text: { memory: "Lesson" } })
        return yield* harness.probe({ revisionID: candidate.id, instruction: "Run" }).pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          makeLayer(tmpSuggest.path, { run: () => Effect.succeed({ tokens: 10, steps: 1, toolErrors: 0 }) }),
        ),
      )
      expect(suggestErr._tag).toBe("HarnessProbe.ModeDisallowedError")

      const tmpDisabled = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      yield* Effect.promise(() => setupGitRepo(tmpDisabled.path, { mode: "probe", maxProbes: 2 }))
      const disabledErr = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        const candidate = yield* store.create({ components: { memory: 1 }, text: { memory: "Lesson" } })
        return yield* harness.probe({ revisionID: candidate.id, instruction: "Run" }).pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          makeLayer(
            tmpDisabled.path,
            { run: () => Effect.succeed({ tokens: 10, steps: 1, toolErrors: 0 }) },
            "harness,-harness_probe",
          ),
        ),
      )
      expect(disabledErr._tag).toBe("HarnessProbe.DisabledError")

      const tmpMax = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      yield* Effect.promise(() => setupGitRepo(tmpMax.path, { mode: "probe", maxProbes: 1 }))
      const maxErr = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        const candidate = yield* store.create({ components: { memory: 1 }, text: { memory: "Lesson" } })
        yield* harness.probe({ revisionID: candidate.id, instruction: "Run 1" })
        return yield* harness.probe({ revisionID: candidate.id, instruction: "Run 2" }).pipe(Effect.flip)
      }).pipe(
        Effect.provide(
          makeLayer(tmpMax.path, { run: () => Effect.succeed({ tokens: 10, steps: 1, toolErrors: 0 }) }),
        ),
      )
      expect(maxErr._tag).toBe("HarnessProbe.BudgetExceededError")
    }),
  )
})
