import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Harness } from "@opencode/core/harness/index"
import { HarnessPropose, MAX_COMPONENT_CHARS } from "@opencode/core/harness/propose"
import { HarnessStore } from "@opencode/core/harness/store"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Harness as HarnessSchema } from "@opencode/schema/harness"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function makeLayer(root: string, runnerImpl: HarnessPropose.RunnerInterface) {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_propose_test"), directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Harness.node, HarnessPropose.node, HarnessStore.node]), [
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
      HarnessPropose.Runner.node.replace(Layer.succeed(HarnessPropose.Runner, runnerImpl)),
      Credential.node.replace(emptyCredentialNode),
      WellKnown.node.replace(emptyWellknownNode),
    ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "harness"))),
    Watcher.testLayer,
  )
}

const sampleSignal: HarnessSchema.Signal = {
  type: "tool_failure",
  sessionID: "ses_propose_1",
  toolID: "edit",
  count: 2,
}

const sampleExperience: HarnessSchema.Experience = new HarnessSchema.Experience({
  cue: "edit_mismatch",
  lesson: "Read target lines before editing",
  evidence: new HarnessSchema.Evidence({ diffLines: 4, toolErrors: 0 }),
  confidence: 0.9,
})

describe("HarnessPropose", () => {
  it.live(
    "produces a staged candidate revision without activating it, deduplicates per signal, and cleans up staging",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      let runCount = 0
      let capturedStaging = ""
      let capturedPrompt = ""

      const runner: HarnessPropose.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            runCount += 1
            capturedStaging = input.stagingDir
            capturedPrompt = input.prompt
            // Baseline file should already be seeded into staging.
            const basePrompt = await fsPromises.readFile(path.join(input.stagingDir, "system_prompt.md"), "utf8")
            expect(basePrompt).toBe("Baseline prompt.")

            await fsPromises.writeFile(
              path.join(input.stagingDir, "tool_guidance.md"),
              "Always read target lines before editing.",
            )
            await fsPromises.mkdir(path.join(input.stagingDir, "skills", "safe-edit"), { recursive: true })
            await fsPromises.writeFile(
              path.join(input.stagingDir, "skills", "safe-edit", "SKILL.md"),
              "---\nname: safe-edit\ndescription: Read before edit\n---\nInstructions.",
            )
            return { tokens: 420, durationMs: 35 }
          }),
      }

      const result = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service

        const baseline = yield* store.create({
          components: { system_prompt: 1 },
          text: { system_prompt: "Baseline prompt." },
        })
        yield* store.activate(baseline.id)

        const first = yield* harness.propose({
          signal: sampleSignal,
          baseline: baseline.id,
          experiences: [sampleExperience],
        })
        const second = yield* harness.propose({
          signal: sampleSignal,
          baseline: baseline.id,
          experiences: [sampleExperience],
        })
        const active = yield* store.active()
        return { baseline, first, second, active }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(runCount).toBe(1)
      expect(capturedPrompt).toContain("edit_mismatch")
      expect(capturedPrompt).toContain("Read target lines before editing")
      expect(result.first.revision.id).toBe("rev_000002")
      expect(result.first.revision.parent).toBe(result.baseline.id)
      expect(result.first.revision.adopted).toBe(false)
      expect(result.first.changedComponents.toSorted()).toEqual(["skills", "tool_guidance"])
      expect(result.first.diff).toContain("tool_guidance.md")
      expect(result.first.diff).toContain("skills/safe-edit/SKILL.md")
      expect(result.first.tokens).toBe(420)
      expect(result.first.durationMs).toBe(35)
      // Deduplicated: repeated call returns the exact same candidate.
      expect(result.second.revision.id).toBe(result.first.revision.id)
      // Never activates candidate.
      expect(result.active?.id).toBe(result.baseline.id)
      // Staging cleaned up.
      expect(fs.existsSync(capturedStaging)).toBe(false)
    }),
  )

  it.live(
    "rejects invalid writes (outside path, bad frontmatter, secret, component budget) with no partial revisions",
    Effect.gen(function* () {
      const cases = [
        {
          name: "path outside harness",
          tag: "HarnessPropose.ValidationError",
          write: async (dir: string) => {
            await fsPromises.writeFile(path.join(dir, ".env"), "FOO=bar")
          },
        },
        {
          name: "invalid SKILL.md frontmatter",
          tag: "HarnessPropose.ValidationError",
          write: async (dir: string) => {
            await fsPromises.mkdir(path.join(dir, "skills", "bad"), { recursive: true })
            await fsPromises.writeFile(path.join(dir, "skills", "bad", "SKILL.md"), "# Missing frontmatter")
          },
        },
        {
          name: "obvious secret",
          tag: "HarnessPropose.SecretDetectedError",
          write: async (dir: string) => {
            await fsPromises.writeFile(path.join(dir, "memory.md"), "Use sk-1234567890abcdef1234")
          },
        },
        {
          name: "component char budget exceeded",
          tag: "HarnessPropose.ValidationError",
          write: async (dir: string) => {
            await fsPromises.writeFile(path.join(dir, "guardrails.md"), "x".repeat(MAX_COMPONENT_CHARS + 1))
          },
        },
      ] as const

      for (const testCase of cases) {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
        let capturedStaging = ""

        const runner: HarnessPropose.RunnerInterface = {
          run: (input) =>
            Effect.promise(async () => {
              capturedStaging = input.stagingDir
              await testCase.write(input.stagingDir)
              return { tokens: 100, durationMs: 10 }
            }),
        }

        const result = yield* Effect.gen(function* () {
          const harness = yield* Harness.Service
          const store = yield* HarnessStore.Service
          const err = yield* harness.propose({ signal: sampleSignal }).pipe(Effect.flip)
          const list = yield* store.list()
          return { err, list }
        }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

        expect(result.err._tag).toBe(testCase.tag)
        expect(result.list).toEqual([])
        expect(fs.existsSync(capturedStaging)).toBe(false)
      }
    }),
  )

  it.live(
    "enforces maxTokens and maxDurationMs from config and cleans up staging",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = path.join(tmp.path, "repo")
      yield* Effect.promise(async () => {
        await fsPromises.mkdir(repoDir, { recursive: true })
        await fsPromises.writeFile(
          path.join(repoDir, "opencode.json"),
          JSON.stringify({
            harness: {
              mode: "probe",
              budgets: { maxProbes: 1, maxTokens: 500, maxDurationMs: 2_000 },
            },
          }),
        )
      })

      let capturedStaging = ""
      const overBudgetRunner: HarnessPropose.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedStaging = input.stagingDir
            await fsPromises.writeFile(path.join(input.stagingDir, "memory.md"), "Lesson.")
            return { tokens: 900, durationMs: 20 }
          }),
      }

      const result = yield* Effect.gen(function* () {
        const harness = yield* Harness.Service
        const store = yield* HarnessStore.Service
        const err = yield* harness.propose({ signal: sampleSignal }).pipe(Effect.flip)
        return { err, list: yield* store.list() }
      }).pipe(Effect.provide(makeLayer(tmp.path, overBudgetRunner)))

      expect(result.err._tag).toBe("HarnessPropose.BudgetExceededError")
      expect(result.list).toEqual([])
      expect(fs.existsSync(capturedStaging)).toBe(false)
    }),
  )
})
