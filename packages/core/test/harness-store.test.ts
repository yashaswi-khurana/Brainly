import fs from "node:fs"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Flag } from "@opencode/core/flag"
import { HarnessStore } from "@opencode/core/harness/store"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function makeLayer(root: string, harnessEnabled = true) {
  const projectDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: projectDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_harness_test"), directory: projectDir, canonical: projectDir },
    vcs: undefined,
  })
  return AppNodeBuilder.build(HarnessStore.node, [
    Global.node.replace(Global.layerWith({ config: path.join(root, "config") })),
    Location.node.replace(Layer.succeed(Location.Service, loc)),
  ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, harnessEnabled ? "harness" : "-harness")))
}

describe("HarnessStore", () => {
  it.live(
    "returns empty when store directory does not exist",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        return {
          list: yield* store.list(),
          active: yield* store.active(),
          missing: yield* store.get("rev_000001"),
          text: yield* store.readText("rev_000001"),
        }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(result.list).toEqual([])
      expect(result.active).toBeUndefined()
      expect(result.missing).toBeUndefined()
      expect(result.text).toEqual({})
    }),
  )

  it.live(
    "creates revisions with monotonic IDs, activates, adopts, and deletes",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const rev1 = yield* store.create({
          components: { system_prompt: 1, skills: 1 },
          text: { system_prompt: "Be concise." },
          files: { "skills/review/SKILL.md": "---\nname: review\ndescription: Review code\n---\nReview." },
        })
        const rev2 = yield* store.create({
          parent: rev1.id,
          components: { guardrails: 1 },
          text: { guardrails: "Never skip tests." },
        })
        yield* store.remove(rev2.id)
        const rev3 = yield* store.create({
          parent: rev1.id,
          components: { memory: 1 },
          text: { memory: "Remember conventions." },
        })

        yield* store.activate(rev1.id)
        const activeAfterActivate = yield* store.active()

        const adopted = yield* store.adopt(rev1.id, {
          why: "Improved review precision",
          evidence: { diffLines: 14, testsPassed: 5, testsFailed: 0 },
        })
        const activeAfterAdopt = yield* store.active()

        yield* store.deactivate()
        const activeAfterDeactivate = yield* store.active()

        return {
          rev1,
          rev2,
          rev3,
          list: yield* store.list(),
          text1: yield* store.readText(rev1.id),
          activeAfterActivate,
          adopted,
          activeAfterAdopt,
          activeAfterDeactivate,
          root: store.root,
        }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(result.rev1.id).toBe("rev_000001")
      expect(result.rev2.id).toBe("rev_000002")
      expect(result.rev3.id).toBe("rev_000003")
      expect(result.list.map((r) => r.id)).toEqual(["rev_000001", "rev_000003"])
      expect(result.text1).toEqual({ system_prompt: "Be concise." })
      expect(result.activeAfterActivate?.id).toBe("rev_000001")
      expect(result.adopted.adopted).toBe(true)
      expect(result.adopted.why).toBe("Improved review precision")
      expect(result.activeAfterAdopt?.adopted).toBe(true)
      expect(result.activeAfterDeactivate).toBeUndefined()

      const expectedRoot = path.join(tmp.path, "config", "project", "proj_harness_test", "harness")
      expect(result.root).toBe(AbsolutePath.make(expectedRoot))
      expect(fs.existsSync(path.join(expectedRoot, "index.json"))).toBe(true)
      expect(fs.existsSync(path.join(expectedRoot, "revisions", "rev_000001", "system_prompt.md"))).toBe(true)
      expect(fs.existsSync(path.join(expectedRoot, "revisions", "rev_000002"))).toBe(false)
    }),
  )

  it.live(
    "rejects unsafe relative paths and gates operations when harness flag is disabled",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))

      const unsafe = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        return yield* store.create({ files: { "../escape.txt": "bad" } }).pipe(Effect.flip)
      }).pipe(Effect.provide(makeLayer(tmp.path, true)))
      expect(unsafe._tag).toBe("HarnessStore.UnsafePathError")

      const disabled = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const err = yield* store.create({ text: { system_prompt: "hi" } }).pipe(Effect.flip)
        return {
          err,
          list: yield* store.list(),
          active: yield* store.active(),
        }
      }).pipe(Effect.provide(makeLayer(tmp.path, false)))
      expect(disabled.err._tag).toBe("HarnessStore.DisabledError")
      expect(disabled.list).toEqual([])
      expect(disabled.active).toBeUndefined()
    }),
  )
})
