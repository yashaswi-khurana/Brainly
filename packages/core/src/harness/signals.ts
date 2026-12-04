export * as HarnessSignals from "./signals.js"

import crypto from "node:crypto"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import type { Event } from "@opencode/schema/event"
import { Harness } from "@opencode/schema/harness"
import type { SessionID } from "@opencode/schema/session-id"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Flag } from "../flag.js"

/** Default budget thresholds when `config.harness.budgets` is not configured. */
export const DEFAULT_THRESHOLDS = {
  maxTokens: 200_000,
  maxDurationMs: 300_000,
  maxSteps: 50,
} as const

export interface Thresholds {
  readonly maxTokens: number
  readonly maxDurationMs: number
  readonly maxSteps: number
}

const READ_TOOLS = new Set(["read", "read_file"])
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch"])
const REJECTION_PATTERN =
  /^(no[,.\s!]|nope\b|wrong\b|stop\b|don't\b|do not\b|undo\b|revert\b|that's wrong|not what i asked|incorrect\b)/iu

const decodeSignal = Schema.decodeUnknownSync(Harness.Signal)

function hashFileID(filepath: string) {
  return `file_${crypto.createHash("sha256").update(filepath).digest("hex").slice(0, 12)}`
}

function extractFilePath(input: Record<string, unknown>): string | undefined {
  const candidate = input.filePath ?? input.path ?? input.file
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined
}

/**
 * Detects `Harness.Signal` values from an ordered sequence of durable session events.
 * Evaluates user rejection markers strictly in memory and never retains raw message text,
 * file contents, or command output.
 */
export function detect(
  sessionID: SessionID,
  events: ReadonlyArray<Event.Payload>,
  thresholds: Thresholds = DEFAULT_THRESHOLDS,
): ReadonlyArray<Harness.Signal> {
  const signals: Harness.Signal[] = []
  const seen = new Set<string>()
  const toolNames = new Map<string, string>()
  const readCounts = new Map<string, number>()
  const editCounts = new Map<string, number>()

  let currentStepID = "session"
  let stepCount = 0
  let totalTokens = 0
  let sessionStartMs: number | undefined
  let sawAssistantTurn = false

  const emit = (stepKey: string, signal: Harness.Signal) => {
    const dedupKey = `${stepKey}:${signal.type}`
    if (seen.has(dedupKey)) return
    seen.add(dedupKey)
    signals.push(decodeSignal(signal))
  }

  for (const event of events) {
    if (sessionStartMs === undefined && event.created > 0) {
      sessionStartMs = event.created
    }
    const data = event.data as Record<string, unknown>

    switch (event.type) {
      case "session.step.started": {
        currentStepID = String(data.assistantMessageID ?? `step_${stepCount + 1}`)
        stepCount += 1
        if (stepCount > thresholds.maxSteps) {
          const durationMs = sessionStartMs !== undefined ? Math.max(0, event.created - sessionStartMs) : 0
          emit(currentStepID, {
            type: "budget",
            sessionID,
            tokens: totalTokens,
            durationMs,
            probes: stepCount,
          })
        }
        break
      }

      case "session.step.ended": {
        sawAssistantTurn = true
        const tokens = data.tokens as
          | { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
          | undefined
        if (tokens) {
          totalTokens +=
            tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
        }
        const durationMs = sessionStartMs !== undefined ? Math.max(0, event.created - sessionStartMs) : 0
        if (totalTokens > thresholds.maxTokens || durationMs > thresholds.maxDurationMs || stepCount > thresholds.maxSteps) {
          emit(currentStepID, {
            type: "budget",
            sessionID,
            tokens: totalTokens,
            durationMs,
            probes: stepCount,
          })
        }
        break
      }

      case "session.usage.recorded": {
        const tokens = data.tokens as
          | { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
          | undefined
        if (tokens) {
          totalTokens +=
            tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
        }
        const durationMs = sessionStartMs !== undefined ? Math.max(0, event.created - sessionStartMs) : 0
        if (totalTokens > thresholds.maxTokens || durationMs > thresholds.maxDurationMs) {
          emit(currentStepID, {
            type: "budget",
            sessionID,
            tokens: totalTokens,
            durationMs,
            probes: stepCount,
          })
        }
        break
      }

      case "session.shell.ended": {
        const shell = data.shell as { id: string; exit?: number; status?: string } | undefined
        if (shell && ((shell.exit !== undefined && shell.exit !== 0) || shell.status === "timeout" || shell.status === "killed")) {
          emit(currentStepID, {
            type: "command_failure",
            sessionID,
            commandID: shell.id,
            exitCode: Math.trunc(shell.exit ?? 1),
            count: 1,
          })
        }
        break
      }

      case "session.tool.input.started": {
        if (typeof data.id === "string" && typeof data.name === "string") {
          toolNames.set(data.id, data.name)
        }
        break
      }

      case "session.tool.called": {
        const callID = typeof data.id === "string" ? data.id : undefined
        const toolName = callID ? toolNames.get(callID) : undefined
        const input = (data.input as Record<string, unknown> | undefined) ?? {}
        const filepath = extractFilePath(input)
        if (toolName && filepath) {
          const fileID = hashFileID(filepath)
          if (READ_TOOLS.has(toolName)) {
            const reads = (readCounts.get(fileID) ?? 0) + 1
            readCounts.set(fileID, reads)
            if (reads >= 3) {
              emit(currentStepID, {
                type: "churn",
                sessionID,
                fileID,
                edits: editCounts.get(fileID) ?? 0,
                steps: stepCount,
              })
            }
          } else if (EDIT_TOOLS.has(toolName)) {
            const edits = (editCounts.get(fileID) ?? 0) + 1
            editCounts.set(fileID, edits)
            if (edits >= 3) {
              emit(currentStepID, {
                type: "churn",
                sessionID,
                fileID,
                edits,
                steps: stepCount,
              })
            }
          }
        }
        break
      }

      case "session.tool.failed": {
        const callID = typeof data.id === "string" ? data.id : undefined
        const stepKey = typeof data.assistantMessageID === "string" ? data.assistantMessageID : currentStepID
        const toolID = (callID && toolNames.get(callID)) || "unknown"
        emit(stepKey, {
          type: "tool_failure",
          sessionID,
          toolID,
          ...(callID ? { callID } : {}),
          count: 1,
        })
        break
      }

      case "session.revert.committed": {
        emit(currentStepID, {
          type: "correction",
          sessionID,
          ...(typeof data.to === "string" ? { messageID: data.to } : {}),
          count: 1,
        })
        break
      }

      case "session.inbox.enqueued": {
        const item = data.item as { type?: string; payload?: { text?: unknown } } | undefined
        if (item?.type === "user") {
          const text = typeof item.payload?.text === "string" ? item.payload.text.trim() : ""
          if (sawAssistantTurn && text.length > 0 && REJECTION_PATTERN.test(text)) {
            emit(currentStepID, {
              type: "correction",
              sessionID,
              ...(typeof data.inboxID === "string" ? { messageID: data.inboxID } : {}),
              count: 1,
            })
          }
          sawAssistantTurn = false
        }
        break
      }

      default:
        break
    }
  }

  return signals
}

export interface Interface {
  readonly signals: (sessionID: SessionID) => Effect.Effect<ReadonlyArray<Harness.Signal>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessSignals") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const flags = yield* Flag.Service

    const resolveThresholds = Effect.fnUntraced(function* (): Effect.fn.Return<Thresholds> {
      const entries = yield* config.entries()
      const configured = Config.latest(entries, "harness")
      return {
        maxTokens: configured?.budgets.maxTokens ?? DEFAULT_THRESHOLDS.maxTokens,
        maxDurationMs: configured?.budgets.maxDurationMs ?? DEFAULT_THRESHOLDS.maxDurationMs,
        maxSteps: DEFAULT_THRESHOLDS.maxSteps,
      }
    })

    const signals = Effect.fn("HarnessSignals.signals")(function* (sessionID: SessionID) {
      if (!(yield* flags.enabled("harness"))) return []
      const thresholds = yield* resolveThresholds()
      const items = yield* Stream.runCollect(bus.log({ aggregateID: sessionID, follow: false }))
      const events = Array.from(items).filter((item): item is Event.Payload => !Bus.isSynced(item))
      return detect(sessionID, events, thresholds)
    })

    return Service.of({ signals })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Config.node, Flag.node],
})
