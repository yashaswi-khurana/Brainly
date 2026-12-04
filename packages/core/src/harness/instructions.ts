export * as HarnessInstructions from "./instructions.js"

import { Context, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Flag } from "../flag.js"
import { Instructions } from "../instructions/index.js"
import { HarnessStore, type TextComponent } from "./store.js"

export const MAX_TOTAL_CHARS = 24_000
export const TRUNCATION_MARKER = "\n...[truncated]"

const sources: ReadonlyArray<{
  readonly component: TextComponent
  readonly key: Instructions.Key
  readonly label: string
}> = [
  { component: "system_prompt", key: Instructions.Key.make("harness/system_prompt"), label: "harness system prompt" },
  { component: "guardrails", key: Instructions.Key.make("harness/guardrails"), label: "harness guardrails" },
  { component: "memory", key: Instructions.Key.make("harness/memory"), label: "harness memory" },
  { component: "tool_guidance", key: Instructions.Key.make("harness/tool_guidance"), label: "harness tool guidance" },
]

export function capTexts(
  texts: Partial<Record<TextComponent, string>>,
  maxChars = MAX_TOTAL_CHARS,
): Partial<Record<TextComponent, string>> {
  let remaining = maxChars
  const result: Partial<Record<TextComponent, string>> = {}
  for (const item of sources) {
    const raw = texts[item.component]
    if (!raw || raw.length === 0) continue
    if (remaining <= 0) break
    if (raw.length <= remaining) {
      result[item.component] = raw
      remaining -= raw.length
      continue
    }
    const keep = Math.max(0, remaining - TRUNCATION_MARKER.length)
    result[item.component] = keep === 0 ? TRUNCATION_MARKER.slice(0, remaining) : raw.slice(0, keep) + TRUNCATION_MARKER
    remaining = 0
  }
  return result
}

export interface Interface {
  readonly load: () => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessInstructions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const store = yield* HarnessStore.Service

    const readCapped = Effect.fnUntraced(function* () {
      const active = yield* store.active()
      if (!active) return {}
      return capTexts(yield* store.readText(active.id))
    })

    const load = Effect.fn("HarnessInstructions.load")(function* () {
      if (!(yield* flags.enabled("harness"))) return Instructions.empty
      const capped = yield* readCapped()
      return Instructions.combine(
        sources.map((item) =>
          Instructions.make({
            key: item.key,
            codec: Schema.toCodecJson(Schema.String),
            read: Effect.succeed(capped[item.component] ?? Instructions.removed),
            render: {
              initial: (current) => current,
              changed: (previous, current) =>
                previous === current ? undefined : `Updated ${item.label}:\n${current}`,
              removed: () => `Previous ${item.label} no longer applies.`,
            },
          }),
        ),
      )
    })

    return Service.of({ load })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, HarnessStore.node],
})
