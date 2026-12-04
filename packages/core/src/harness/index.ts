export * as Harness from "./index.js"

import { Context, Effect, Layer } from "effect"
import type { Harness as HarnessSchema } from "@opencode/schema/harness"
import type { SessionID } from "@opencode/schema/session-id"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { HarnessBootstrap } from "./bootstrap.js"
import { HarnessInstructions } from "./instructions.js"
import { HarnessMaterialize } from "./materialize.js"
import { HarnessProbe } from "./probe.js"
import { HarnessPropose } from "./propose.js"
import { HarnessSignals } from "./signals.js"
import { HarnessStore } from "./store.js"

export interface Interface {
  readonly store: HarnessStore.Interface
  readonly materialize: HarnessMaterialize.Interface["materialize"]
  readonly instructions: HarnessInstructions.Interface["load"]
  readonly bootstrap: HarnessBootstrap.Interface["bootstrap"]
  readonly status: HarnessBootstrap.Interface["status"]
  readonly signals: (sessionID: SessionID) => Effect.Effect<ReadonlyArray<HarnessSchema.Signal>>
  readonly propose: HarnessPropose.Interface["propose"]
  readonly probe: HarnessProbe.Interface["probe"]
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Harness") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const store = yield* HarnessStore.Service
    const materializer = yield* HarnessMaterialize.Service
    const instructions = yield* HarnessInstructions.Service
    const bootstrapper = yield* HarnessBootstrap.Service
    const detector = yield* HarnessSignals.Service
    const proposer = yield* HarnessPropose.Service
    const prober = yield* HarnessProbe.Service

    return Service.of({
      store,
      materialize: materializer.materialize,
      instructions: instructions.load,
      bootstrap: bootstrapper.bootstrap,
      status: bootstrapper.status,
      signals: detector.signals,
      propose: proposer.propose,
      probe: prober.probe,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    HarnessStore.node,
    HarnessMaterialize.node,
    HarnessInstructions.node,
    HarnessBootstrap.node,
    HarnessSignals.node,
    HarnessPropose.node,
    HarnessProbe.node,
  ],
})
