import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Flag } from "@opencode/core/flag"
import { Harness } from "@opencode/core/harness/index"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionMessage } from "@opencode/core/session/message"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Money } from "@opencode/schema/money"
import { SessionID } from "@opencode/schema/session-id"
import { Shell } from "@opencode/schema/shell"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { tmpdir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

function makeLayer(root: string, harnessEnabled = true) {
  const repoDir = AbsolutePath.make(path.join(root, "repo"))
  const loc = Location.Service.of({
    directory: repoDir,
    workspaceID: undefined,
    project: { id: Project.ID.make("proj_signals_test"), directory: repoDir, canonical: repoDir },
    vcs: undefined,
  })
  return Layer.merge(
    AppNodeBuilder.build(LayerNode.group([Harness.node, Bus.node]), [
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
      Bus.node.replace(Bus.configured({ persist: true })),
      Credential.node.replace(emptyCredentialNode),
      WellKnown.node.replace(emptyWellknownNode),
    ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, harnessEnabled ? "harness" : "-harness"))),
    Watcher.testLayer,
  )
}

const modelRef = Model.Ref.make({ providerID: "openai" as never, id: "gpt-5" as never })

describe("HarnessSignals", () => {
  it.live(
    "detects all five signal types from durable session events, deduplicates per step and type, and strips text",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const repoDir = path.join(tmp.path, "repo")
      yield* Effect.promise(async () => {
        await fsPromises.mkdir(repoDir, { recursive: true })
        await fsPromises.writeFile(
          path.join(repoDir, "opencode.json"),
          JSON.stringify({
            harness: {
              mode: "suggest",
              budgets: { maxProbes: 2, maxTokens: 1_000, maxDurationMs: 60_000 },
            },
          }),
        )
      })

      const sessionID = SessionID.make("ses_signals_1")
      const step1 = SessionMessage.ID.make("msg_step_1")
      const step2 = SessionMessage.ID.make("msg_step_2")
      const userMsg = SessionMessage.ID.make("msg_user_reject")

      const signals = yield* Effect.gen(function* () {
        const bus = yield* Bus.Service
        const harness = yield* Harness.Service

        yield* bus.publish(SessionEvent.Created, {
          sessionID,
          projectID: Project.ID.make("proj_signals_test"),
          location: { directory: AbsolutePath.make(repoDir) },
          slug: "signals-test",
          version: "1",
        })

        // Step 1: two shell failures (deduplicated to 1), one tool failure, 3 reads of same file (churn).
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID: step1,
          agent: Agent.defaultID,
          model: modelRef,
          started: 1_000,
        })

        for (const [id, exit] of [
          ["sh_1", 1],
          ["sh_2", 2],
        ] as const) {
          yield* bus.publish(SessionEvent.Shell.Ended, {
            sessionID,
            shell: {
              id: Shell.ID.make(id),
              status: "exited",
              command: "secret-cmd --token=abc",
              cwd: repoDir,
              shell: "sh",
              file: "/tmp/out.log",
              exit,
              metadata: {},
              time: { started: 1_000, completed: 1_100 },
            },
            output: { output: "SECRET_OUTPUT", cursor: 13, size: 13, truncated: false },
          })
        }

        yield* bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID,
          assistantMessageID: step1,
          id: "call_1",
          name: "read",
        })
        for (let i = 0; i < 3; i++) {
          yield* bus.publish(SessionEvent.Tool.Called, {
            sessionID,
            assistantMessageID: step1,
            id: "call_1",
            input: { filePath: "src/secret.ts" },
            executed: true,
          })
        }

        yield* bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID,
          assistantMessageID: step1,
          id: "call_2",
          name: "bash",
        })
        yield* bus.publish(SessionEvent.Tool.Failed, {
          sessionID,
          assistantMessageID: step1,
          id: "call_2",
          error: { type: "tool.failed", message: "boom" } as never,
          executed: true,
        })

        // Step 1 ends with 1,500 tokens (> configured 1,000 maxTokens -> budget signal).
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID: step1,
          finish: "stop",
          cost: Money.USD.zero,
          tokens: { input: 1_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
        })

        // User message immediately after assistant turn with rejection marker -> correction signal.
        yield* bus.publish(SessionEvent.InboxEnqueued, {
          sessionID,
          inboxID: userMsg,
          item: {
            type: "user",
            payload: { text: "No, wrong file! Do not edit that." },
            delivery: "steer",
          },
        })

        // Step 2: revert committed -> another correction signal in step 2.
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID: step2,
          agent: Agent.defaultID,
          model: modelRef,
          started: 3_000,
        })
        yield* bus.publish(SessionEvent.RevertEvent.Committed, {
          sessionID,
          to: step1,
        })

        return yield* harness.signals(sessionID)
      }).pipe(Effect.provide(makeLayer(tmp.path, true)))

      const types = signals.map((s) => s.type)
      expect(types).toContain("command_failure")
      expect(types).toContain("tool_failure")
      expect(types).toContain("churn")
      expect(types).toContain("budget")
      expect(types).toContain("correction")

      // Deduplicated per step and type: only 1 command_failure in step 1.
      expect(signals.filter((s) => s.type === "command_failure")).toHaveLength(1)
      expect(signals.filter((s) => s.type === "correction")).toHaveLength(2)

      // Never emits raw message text, file contents, or command output.
      const serialized = JSON.stringify(signals)
      expect(serialized).not.toContain("secret-cmd")
      expect(serialized).not.toContain("SECRET_OUTPUT")
      expect(serialized).not.toContain("No, wrong file!")
      expect(serialized).not.toContain("src/secret.ts")
    }),
  )

  it.live(
    "returns empty when harness flag is disabled",
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir()))
      const result = yield* Effect.gen(function* () {
        const harness = yield* Harness.Service
        return yield* harness.signals(SessionID.make("ses_disabled"))
      }).pipe(Effect.provide(makeLayer(tmp.path, false)))

      expect(result).toEqual([])
    }),
  )
})
