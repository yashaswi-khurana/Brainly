import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { HarnessCompose, compareEvidence } from "@opencode/core/harness/compose"
import { HarnessExperience } from "@opencode/core/harness/experience"
import { Harness } from "@opencode/core/harness/index"
import { HarnessStore } from "@opencode/core/harness/store"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { WellKnown } from "@opencode/core/wellknown"
import { Harness as HarnessSchema } from "@opencode/schema/harness"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function makeLayer(root: string, flags = "harness") {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_compose_test"), directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Harness.node, HarnessCompose.node, HarnessExperience.node, HarnessStore.node]),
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
        Credential.node.replace(emptyCredentialNode),
        WellKnown.node.replace(emptyWellknownNode),
      ],
    ).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags))),
    Watcher.testLayer,
  )
}

function ev(fields: {
  diffLines?: number
  testsPassed?: number
  testsFailed?: number
  toolErrors?: number
  steps?: number
}): HarnessSchema.Evidence {
  return new HarnessSchema.Evidence({
    diffLines: fields.diffLines ?? 5,
    testsPassed: fields.testsPassed,
    testsFailed: fields.testsFailed,
    toolErrors: fields.toolErrors,
    steps: fields.steps,
  })
}

describe("HarnessCompose", () => {
  it.live(
    "compareEvidence enforces passing tests, tiebreakers, regression guard, and tie-keeps-baseline",
    Effect.sync(() => {
      const base = ev({ testsPassed: 4, testsFailed: 0, toolErrors: 2, steps: 6 })

      const morePassing = compareEvidence(ev({ testsPassed: 5, testsFailed: 0, toolErrors: 3, steps: 8 }), base)
      expect(morePassing.adopt).toBe(true)
      expect(morePassing.why).toContain("more passing tests")

      const regressedPass = compareEvidence(ev({ testsPassed: 3, testsFailed: 0, toolErrors: 0, steps: 1 }), base)
      expect(regressedPass.adopt).toBe(false)
      expect(regressedPass.why).toContain("regressed")

      const regressedFail = compareEvidence(ev({ testsPassed: 4, testsFailed: 1, toolErrors: 0, steps: 1 }), base)
      expect(regressedFail.adopt).toBe(false)
      expect(regressedFail.why).toContain("regressed")

      const fewerErrors = compareEvidence(ev({ testsPassed: 4, testsFailed: 0, toolErrors: 1, steps: 9 }), base)
      expect(fewerErrors.adopt).toBe(true)
      expect(fewerErrors.why).toContain("fewer tool errors")

      const fewerSteps = compareEvidence(ev({ testsPassed: 4, testsFailed: 0, toolErrors: 2, steps: 4 }), base)
      expect(fewerSteps.adopt).toBe(true)
      expect(fewerSteps.why).toContain("fewer steps")

      const exactTie = compareEvidence(ev({ testsPassed: 4, testsFailed: 0, toolErrors: 2, steps: 6 }), base)
      expect(exactTie.adopt).toBe(false)
      expect(exactTie.why).toContain("Kept baseline")
    }),
  )

  it.live(
    "adopts winning candidate, keeps parent, materializes, appends deterministic lesson, and rolls back",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const harness = yield* Harness.Service
        const store = yield* HarnessStore.Service
        const exp = yield* HarnessExperience.Service

        const base = yield* store.create({
          components: { skills: 1 },
          files: {
            "skills/base/SKILL.md": "---\nname: base\ndescription: Base skill\n---\nBase.",
          },
        })
        yield* harness.compose({
          candidateID: base.id,
          candidateEvidence: ev({ testsPassed: 3, testsFailed: 0, toolErrors: 2, steps: 5 }),
          cue: "initial_baseline",
        })

        const candidate = yield* store.create({
          parent: base.id,
          components: { skills: 2, tool_guidance: 1 },
          text: { tool_guidance: "Read target lines first." },
          files: {
            "skills/base/SKILL.md": "---\nname: base\ndescription: Base skill\n---\nBase.",
            "skills/safe-edit/SKILL.md": "---\nname: safe-edit\ndescription: Safe edit\n---\nRead first.",
          },
        })

        const adopted = yield* harness.compose({
          candidateID: candidate.id,
          candidateEvidence: ev({ testsPassed: 5, testsFailed: 0, toolErrors: 1, steps: 4 }),
          cue: "safe_edit_adoption",
          touchedPaths: ["packages/core/src/harness/compose.ts"],
        })

        const activeAfterAdopt = yield* store.active()
        const promptAfterAdopt = yield* exp.readImprovementPrompt()
        const coreExperiences = yield* exp.read("core")
        const skillPath = path.join(path.dirname(store.root), "skills", "safe-edit", "SKILL.md")
        const skillExistsAfterAdopt = fs.existsSync(skillPath)

        // Rollback to base revision and verify materialization + audit log.
        const rolledBack = yield* harness.rollback(base.id, "verification check")
        const activeAfterRollback = yield* store.active()
        const skillExistsAfterRollback = fs.existsSync(skillPath)
        const baseSkillExists = fs.existsSync(path.join(path.dirname(store.root), "skills", "base", "SKILL.md"))
        const rollbacks = yield* harness.rollbacks()
        const allRevisions = yield* store.list()

        return {
          base,
          adopted,
          activeAfterAdopt,
          promptAfterAdopt,
          coreExperiences,
          skillExistsAfterAdopt,
          rolledBack,
          activeAfterRollback,
          skillExistsAfterRollback,
          baseSkillExists,
          rollbacks,
          allRevisions,
        }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(result.adopted.adopted).toBe(true)
      expect(result.adopted.revision.adopted).toBe(true)
      expect(result.adopted.revision.parent).toBe(result.base.id)
      expect(result.adopted.revision.why).toContain("more passing tests")
      expect(result.adopted.revision.evidence?.testsPassed).toBe(5)
      expect(result.activeAfterAdopt?.id).toBe(result.adopted.revision.id)
      expect(result.skillExistsAfterAdopt).toBe(true)
      expect(result.promptAfterAdopt.content).toContain("[safe_edit_adoption]")
      expect(result.promptAfterAdopt.content).toContain(result.adopted.revision.id)
      expect(result.promptAfterAdopt.version).toBeGreaterThanOrEqual(2)
      expect(result.coreExperiences).toHaveLength(1)
      expect(result.coreExperiences[0]?.cue).toBe("safe_edit_adoption")

      expect(result.activeAfterRollback?.id).toBe(result.base.id)
      expect(result.skillExistsAfterRollback).toBe(false)
      expect(result.baseSkillExists).toBe(true)
      expect(result.rollbacks).toHaveLength(1)
      expect(result.rollbacks[0]?.action).toBe("rollback")
      expect(result.rollbacks[0]?.targetRevisionID).toBe(result.base.id)
      expect(result.rollbacks[0]?.previousRevisionID).toBe(result.adopted.revision.id)
      expect(result.allRevisions).toHaveLength(2)
    }),
  )

  it.live(
    "keeps baseline on regression or tie without modifying active revision or improvement prompt",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const harness = yield* Harness.Service
        const store = yield* HarnessStore.Service
        const exp = yield* HarnessExperience.Service

        const base = yield* store.create({
          components: { system_prompt: 1 },
          text: { system_prompt: "Base" },
        })
        yield* harness.compose({
          candidateID: base.id,
          candidateEvidence: ev({ testsPassed: 4, testsFailed: 0, toolErrors: 1, steps: 3 }),
          cue: "base",
        })
        const promptBefore = yield* exp.readImprovementPrompt()

        const regressed = yield* store.create({
          parent: base.id,
          components: { system_prompt: 2 },
          text: { system_prompt: "Regressed" },
        })
        const resRegressed = yield* harness.compose({
          candidateID: regressed.id,
          candidateEvidence: ev({ testsPassed: 3, testsFailed: 1, toolErrors: 0, steps: 1 }),
        })

        const tied = yield* store.create({
          parent: base.id,
          components: { system_prompt: 2 },
          text: { system_prompt: "Tied" },
        })
        const resTied = yield* harness.compose({
          candidateID: tied.id,
          candidateEvidence: ev({ testsPassed: 4, testsFailed: 0, toolErrors: 1, steps: 3 }),
        })

        const active = yield* store.active()
        const promptAfter = yield* exp.readImprovementPrompt()
        const revRegressed = yield* store.get(regressed.id)
        const revTied = yield* store.get(tied.id)
        const missingRollback = yield* harness.rollback("rev_999999").pipe(Effect.flip)

        return {
          base,
          resRegressed,
          resTied,
          active,
          promptBefore,
          promptAfter,
          revRegressed,
          revTied,
          missingRollback,
        }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(result.resRegressed.adopted).toBe(false)
      expect(result.resTied.adopted).toBe(false)
      expect(result.active?.id).toBe(result.base.id)
      expect(result.revRegressed?.adopted).toBe(false)
      expect(result.revTied?.adopted).toBe(false)
      expect(result.promptAfter.content).toBe(result.promptBefore.content)
      expect(result.missingRollback._tag).toBe("HarnessCompose.NotFoundError")

      // Verify rollbacks.jsonl was not created when no rollback occurred.
      const storeRoot = path.join(tmp.path, "config", "project", "proj_compose_test", "harness")
      expect(fs.existsSync(path.join(storeRoot, "rollbacks.jsonl"))).toBe(false)
      const promptStat = yield* Effect.promise(() => fsPromises.stat(path.join(storeRoot, "improvement", "prompt.md")))
      expect(promptStat.isFile()).toBe(true)
    }),
  )
})
