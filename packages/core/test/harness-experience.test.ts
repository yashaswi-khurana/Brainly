import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { HarnessExperience, resolveDomain } from "@opencode/core/harness/experience"
import { Harness } from "@opencode/core/harness/index"
import { HarnessPropose } from "@opencode/core/harness/propose"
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

function makeLayer(root: string, runnerImpl?: HarnessPropose.RunnerInterface) {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_exp_test"), directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  const runner: HarnessPropose.RunnerInterface = runnerImpl ?? {
    run: () => Effect.succeed({ tokens: 50, durationMs: 5 }),
  }
  return Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([Harness.node, HarnessExperience.node, HarnessPropose.node, HarnessStore.node]),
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
        HarnessPropose.Runner.node.replace(Layer.succeed(HarnessPropose.Runner, runner)),
        Credential.node.replace(emptyCredentialNode),
        WellKnown.node.replace(emptyWellknownNode),
      ],
    ).pipe(Layer.provide(Layer.succeed(Flag.Overrides, "harness"))),
    Watcher.testLayer,
  )
}

describe("HarnessExperience", () => {
  it.live(
    "derives domain from touched paths and labels only",
    Effect.sync(() => {
      expect(resolveDomain({ labels: ["domain:tui", "bug"] })).toBe("tui")
      expect(resolveDomain({ labels: ["area:server"] })).toBe("server")
      expect(
        resolveDomain({
          touchedPaths: [
            "packages/core/src/harness/compose.ts",
            "packages/core/test/harness-compose.test.ts",
            "packages/tui/src/app.tsx",
          ],
        }),
      ).toBe("core")
      expect(resolveDomain({})).toBe("general")
    }),
  )

  it.live(
    "stores domain EXPERIENCE.md and proposer reads only its own domain",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      let capturedPrompt = ""
      let capturedExperiences: ReadonlyArray<HarnessSchema.Experience> = []

      const runner: HarnessPropose.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedPrompt = input.prompt
            capturedExperiences = input.experiences
            await fsPromises.writeFile(path.join(input.stagingDir, "memory.md"), "Core note.")
            return { tokens: 120, durationMs: 10 }
          }),
      }

      const result = yield* Effect.gen(function* () {
        const exp = yield* HarnessExperience.Service
        const harness = yield* Harness.Service

        yield* exp.append(
          "core",
          new HarnessSchema.Experience({
            cue: "core_cue",
            lesson: "Verify Effect layer deps before running.",
            evidence: new HarnessSchema.Evidence({ diffLines: 8, testsPassed: 4, testsFailed: 0 }),
            confidence: 0.9,
          }),
        )
        yield* exp.append(
          "tui",
          new HarnessSchema.Experience({
            cue: "tui_cue",
            lesson: "Avoid raw theme hue tokens.",
            evidence: new HarnessSchema.Evidence({ diffLines: 3, testsPassed: 2, testsFailed: 0 }),
            confidence: 0.85,
          }),
        )

        const coreRead = yield* exp.read("core")
        const tuiRead = yield* exp.read("tui")

        yield* harness.propose({
          signal: { type: "tool_failure", sessionID: "ses_exp_1", toolID: "edit", count: 1 },
          touchedPaths: ["packages/core/src/harness/compose.ts"],
        })

        return {
          coreFile: exp.experienceFile("core"),
          tuiFile: exp.experienceFile("tui"),
          coreRead,
          tuiRead,
        }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(result.coreFile.endsWith(path.join("harness", "experience", "core", "EXPERIENCE.md"))).toBe(true)
      expect(result.tuiFile.endsWith(path.join("harness", "experience", "tui", "EXPERIENCE.md"))).toBe(true)
      expect(fs.existsSync(result.coreFile)).toBe(true)
      expect(fs.existsSync(result.tuiFile)).toBe(true)
      expect(result.coreRead).toHaveLength(1)
      expect(result.coreRead[0]?.confidence).toBe(0.9)
      expect(result.tuiRead).toHaveLength(1)

      expect(capturedExperiences).toHaveLength(1)
      expect(capturedExperiences[0]?.cue).toBe("core_cue")
      expect(capturedPrompt).toContain("core_cue")
      expect(capturedPrompt).not.toContain("tui_cue")
    }),
  )

  it.live(
    "maintains editable and versioned improvement/prompt.md and rejects secrets or raw message blocks",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      let capturedPrompt = ""

      const runner: HarnessPropose.RunnerInterface = {
        run: (input) =>
          Effect.promise(async () => {
            capturedPrompt = input.prompt
            await fsPromises.writeFile(path.join(input.stagingDir, "memory.md"), "Updated.")
            return { tokens: 80, durationMs: 8 }
          }),
      }

      const result = yield* Effect.gen(function* () {
        const exp = yield* HarnessExperience.Service
        const harness = yield* Harness.Service

        const v1 = yield* exp.readImprovementPrompt()
        // Simulate external user edit directly on harness/improvement/prompt.md.
        yield* Effect.promise(() =>
          fsPromises.writeFile(v1.path, `${v1.content}\nCustom guideline: prefer small diffs.\n`),
        )
        const v2 = yield* exp.readImprovementPrompt()
        const v3 = yield* exp.appendImprovementLesson({
          revisionID: "rev_000001",
          whatChanged: "tool_guidance",
          evidence: new HarnessSchema.Evidence({ diffLines: 6, testsPassed: 5, testsFailed: 0 }),
          cue: "read_before_edit",
        })

        yield* harness.propose({
          signal: { type: "correction", sessionID: "ses_exp_2", count: 1 },
        })

        const secretErr = yield* exp
          .append(
            "core",
            new HarnessSchema.Experience({
              cue: "bad_cue",
              lesson: "Use token sk-1234567890abcdef1234",
              evidence: new HarnessSchema.Evidence({ diffLines: 1 }),
            }),
          )
          .pipe(Effect.flip)

        const multilineErr = yield* exp
          .append(
            "core",
            new HarnessSchema.Experience({
              cue: "bad_cue",
              lesson: "line 1\nline 2",
              evidence: new HarnessSchema.Evidence({ diffLines: 1 }),
            }),
          )
          .pipe(Effect.flip)

        return { v1, v2, v3, secretErr, multilineErr }
      }).pipe(Effect.provide(makeLayer(tmp.path, runner)))

      expect(result.v1.version).toBe(1)
      expect(result.v2.version).toBe(2)
      expect(result.v3.version).toBe(3)
      expect(result.v3.content).toContain("Custom guideline: prefer small diffs.")
      expect(result.v3.content).toContain("[read_before_edit] (rev_000001)")
      expect(capturedPrompt).toContain("Custom guideline: prefer small diffs.")
      expect(capturedPrompt).toContain("[read_before_edit] (rev_000001)")
      expect(result.secretErr._tag).toBe("HarnessExperience.SecretDetectedError")
      expect(result.multilineErr._tag).toBe("HarnessExperience.ValidationError")

      const historyDir = path.join(path.dirname(result.v1.path), "history")
      expect(fs.existsSync(path.join(historyDir, "v000001.md"))).toBe(true)
      expect(fs.existsSync(path.join(historyDir, "v000002.md"))).toBe(true)
      expect(fs.existsSync(path.join(historyDir, "v000003.md"))).toBe(true)
    }),
  )
})
