import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer, Option } from "effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { ConfigSkillPlugin } from "@opencode/core/config/plugin/skill"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { HarnessInstructions, MAX_TOTAL_CHARS, TRUNCATION_MARKER } from "@opencode/core/harness/instructions"
import { HarnessMaterialize } from "@opencode/core/harness/materialize"
import { HarnessStore } from "@opencode/core/harness/store"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { SkillDiscovery } from "@opencode/core/skill/discovery"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { WellKnown } from "@opencode/core/wellknown"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const emptyDiscovery = SkillDiscovery.Service.of({ pull: () => Effect.succeed([]) })

function makeLayer(root: string, harnessEnabled = true) {
  const projectDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: projectDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_materialize_test"), directory: projectDir, canonical: projectDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(
      LayerNode.group([
        HarnessStore.node,
        HarnessMaterialize.node,
        HarnessInstructions.node,
        Config.node,
        Agent.node,
        Skill.node,
        SkillDiscovery.node,
        FSUtil.node,
        Global.node,
        Location.node,
      ]),
      [
        Global.node.replace(
          Global.layerWith({
            config: path.join(root, "config"),
            home: path.join(root, "home"),
            data: path.join(root, "data"),
            cache: path.join(root, "cache"),
          }),
        ),
        Location.node.replace(Layer.succeed(Location.Service, loc)),
        SkillDiscovery.node.replace(Layer.succeed(SkillDiscovery.Service, emptyDiscovery)),
        Credential.node.replace(emptyCredentialNode),
        WellKnown.node.replace(emptyWellknownNode),
      ],
    ).pipe(Layer.provide(Layer.succeed(Flag.Overrides, harnessEnabled ? "harness,project_overlay" : "-harness,project_overlay"))),
    Watcher.testLayer,
  )
}

describe("HarnessMaterialize", () => {
  it.live(
    "materializes overlay directories for real loaders, preserves user files, and is idempotent",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const overlayDir = path.join(tmp.path, "config", "project", "proj_materialize_test")
      yield* Effect.promise(async () => {
        await fsPromises.mkdir(path.join(tmp.path, "repo"), { recursive: true })
        await fsPromises.mkdir(path.join(overlayDir, "skills", "user-skill"), { recursive: true })
        await fsPromises.writeFile(
          path.join(overlayDir, "skills", "user-skill", "SKILL.md"),
          "---\nname: user-skill\ndescription: User owned skill\n---\nKeep me.",
        )
        await fsPromises.mkdir(path.join(overlayDir, "scripts"), { recursive: true })
        await fsPromises.writeFile(path.join(overlayDir, "scripts", "user.sh"), "#!/bin/sh\necho user\n")
      })

      const first = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const materializer = yield* HarnessMaterialize.Service
        const rev1 = yield* store.create({
          components: { skills: 1, sub_agents: 1, scripts: 1, plugins: 1 },
          files: {
            "skills/harness-skill/SKILL.md": "---\nname: harness-skill\ndescription: Harness skill\n---\nBody.",
            "sub_agents/harness-agent.md": "---\ndescription: Harness subagent\nmode: subagent\n---\nSubagent prompt.",
            "scripts/check.sh": "#!/bin/sh\necho check\n",
            "plugin/index.ts": "export default {}\n",
          },
        })
        yield* store.activate(rev1.id)
        const mat1 = yield* materializer.materialize()
        const mat2 = yield* materializer.materialize()
        const rev1After = yield* store.get(rev1.id)

        return { rev1, mat1, mat2, rev1After }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      const loaded = yield* Effect.gen(function* () {
        const skills = yield* Skill.Service
        const agents = yield* Agent.Service
        const loadedSkills: string[] = []
        yield* ConfigSkillPlugin.Plugin.effect(
          host({
            skill: {
              ...host().skill,
              transform: (fn) =>
                Effect.sync(() => {
                  fn({
                    get: () => undefined,
                    list: () => [],
                    add: (skill) => {
                      loadedSkills.push(skill.name)
                    },
                    update: () => undefined,
                    remove: () => undefined,
                  })
                  return { dispose: Effect.void }
                }),
              reload: () => skills.reload(),
            },
          }),
        )
        yield* ConfigAgentPlugin.Plugin.effect(host({ agent: agentHost(agents) }))
        const loadedAgent = yield* agents.get(Agent.ID.make("harness-agent"))
        return { loadedSkills, loadedAgent }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(first.mat1).toEqual({ activeRevisionID: "rev_000001", written: 4, removed: 0 })
      expect(first.mat2).toEqual({ activeRevisionID: "rev_000001", written: 0, removed: 0 })
      // Never adopts during materialization.
      expect(first.rev1After?.adopted).toBe(false)

      // Real loaders pick up materialized skill and subagent alongside user-owned skill.
      expect(loaded.loadedSkills.toSorted()).toEqual(["harness-skill", "user-skill"])
      expect(loaded.loadedAgent?.description).toBe("Harness subagent")
      expect(fs.existsSync(path.join(overlayDir, "scripts", "check.sh"))).toBe(true)
      expect(fs.existsSync(path.join(overlayDir, "plugin", "index.ts"))).toBe(true)

      // Switch to a second revision with different files: old owned files are removed, user files remain.
      const second = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const materializer = yield* HarnessMaterialize.Service
        const rev2 = yield* store.create({
          parent: first.rev1.id,
          components: { scripts: 2 },
          files: {
            "scripts/new-check.sh": "#!/bin/sh\necho new\n",
          },
        })
        yield* store.activate(rev2.id)
        const matSwitch = yield* materializer.materialize()
        yield* store.deactivate()
        const matClear = yield* materializer.materialize()
        return { matSwitch, matClear }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(second.matSwitch).toEqual({ activeRevisionID: "rev_000002", written: 1, removed: 4 })
      expect(second.matClear).toEqual({ activeRevisionID: undefined, written: 0, removed: 1 })

      expect(fs.existsSync(path.join(overlayDir, "skills", "harness-skill", "SKILL.md"))).toBe(false)
      expect(fs.existsSync(path.join(overlayDir, "agent", "harness-agent.md"))).toBe(false)
      expect(fs.existsSync(path.join(overlayDir, "scripts", "new-check.sh"))).toBe(false)
      expect(fs.existsSync(path.join(overlayDir, "skills", "user-skill", "SKILL.md"))).toBe(true)
      expect(fs.existsSync(path.join(overlayDir, "scripts", "user.sh"))).toBe(true)
    }),
  )

  it.live(
    "is a no-op when the harness flag is disabled",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const materializer = yield* HarnessMaterialize.Service
        const instructions = yield* HarnessInstructions.Service
        return {
          mat: yield* materializer.materialize(),
          list: yield* instructions.load(),
        }
      }).pipe(Effect.provide(makeLayer(tmp.path, false)))

      expect(result.mat).toEqual({ activeRevisionID: undefined, written: 0, removed: 0 })
      expect(result.list).toEqual([])
    }),
  )
})

describe("HarnessInstructions", () => {
  it.live(
    "renders initial, changed, and removed instruction sources and enforces 24k cap with truncation marker",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))

      const step1 = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const instructions = yield* HarnessInstructions.Service
        const rev1 = yield* store.create({
          components: { system_prompt: 1, guardrails: 1, memory: 1, tool_guidance: 1 },
          text: {
            system_prompt: "System v1",
            guardrails: "Guardrails v1",
            memory: "Memory v1",
            tool_guidance: "Guidance v1",
          },
        })
        yield* store.activate(rev1.id)
        const list = yield* instructions.load()
        const observed = yield* Instructions.read(list)
        const admission = yield* Instructions.diff(observed)
        const values = Object.fromEntries(
          Object.entries(admission.delta).map(([k, h]) => [k, admission.blobs[h as string]!]),
        )
        const initial = Instructions.renderInitial(list, values)
        return { rev1, list, admission, values, initial }
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(step1.list.map((s) => s.key)).toEqual([
        Instructions.Key.make("harness/system_prompt"),
        Instructions.Key.make("harness/guardrails"),
        Instructions.Key.make("harness/memory"),
        Instructions.Key.make("harness/tool_guidance"),
      ])
      expect(step1.initial.map((item) => item.text)).toEqual([
        "System v1",
        "Guardrails v1",
        "Memory v1",
        "Guidance v1",
      ])

      const step2 = yield* Effect.gen(function* () {
        const store = yield* HarnessStore.Service
        const instructions = yield* HarnessInstructions.Service
        const rev2 = yield* store.create({
          parent: step1.rev1.id,
          components: { system_prompt: 2, memory: 1 },
          text: {
            system_prompt: "System v2",
            memory: "Memory v1",
          },
        })
        yield* store.activate(rev2.id)
        const list = yield* instructions.load()
        const observed = yield* Instructions.read(list)
        const previousHashes = Instructions.applyHashDelta({}, step1.admission.delta)
        const admission = yield* Instructions.diff(observed, previousHashes)
        const delta = Object.fromEntries(
          Object.entries(admission.delta).map(([k, v]) => [
            k,
            v === "removed" ? Option.none() : Option.some(admission.blobs[v as string]!),
          ]),
        )
        return Instructions.renderUpdate(list, step1.values, delta)
      }).pipe(Effect.provide(makeLayer(tmp.path)))

      expect(step2).toContain("Updated harness system prompt:\nSystem v2")
      expect(step2).toContain("Previous harness guardrails no longer applies.")
      expect(step2).toContain("Previous harness tool guidance no longer applies.")
      expect(step2).not.toContain("Memory v1")

      const capped = HarnessInstructions.capTexts({
        system_prompt: "a".repeat(15_000),
        guardrails: "b".repeat(15_000),
        memory: "c".repeat(1_000),
      })
      const totalLength = Object.values(capped).reduce((sum, text) => sum + (text?.length ?? 0), 0)
      expect(totalLength).toBe(MAX_TOTAL_CHARS)
      expect(capped.guardrails?.endsWith(TRUNCATION_MARKER)).toBe(true)
      expect(capped.memory).toBeUndefined()
    }),
  )
})
