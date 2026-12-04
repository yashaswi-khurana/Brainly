export * as HarnessCompose from "./compose.js"

import fsPromises from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Flag } from "../flag.js"
import { NonNegativeInt } from "../schema.js"
import { HarnessExperience } from "./experience.js"
import { HarnessMaterialize } from "./materialize.js"
import { HarnessStore } from "./store.js"

const RollbackRecordSchema = Schema.Struct({
  timestamp: NonNegativeInt,
  action: Schema.Literal("rollback"),
  targetRevisionID: Schema.NonEmptyString,
  previousRevisionID: Schema.optional(Schema.NonEmptyString),
  reason: Schema.optional(Schema.NonEmptyString),
})
export type RollbackRecord = typeof RollbackRecordSchema.Type

const decodeRollbackRecord = Schema.decodeUnknownSync(RollbackRecordSchema)
const encodeRollbackRecord = Schema.encodeSync(RollbackRecordSchema)

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessCompose.DisabledError", {}) {
  override get message() {
    return "Harness feature flag is disabled"
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("HarnessCompose.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `Harness revision not found: ${this.id}`
  }
}

export class ValidationError extends Schema.TaggedError<ValidationError>()("HarnessCompose.ValidationError", {
  message: Schema.String,
}) {}

export type Error = DisabledError | NotFoundError | ValidationError | HarnessExperience.Error

export interface EvidenceComparison {
  readonly adopt: boolean
  readonly why: string
}

export interface ComposeInput {
  readonly candidateID: string
  readonly candidateEvidence: Harness.Evidence
  readonly baselineID?: string
  readonly baselineEvidence?: Harness.Evidence
  readonly cue?: string
  readonly lesson?: string
  readonly confidence?: number
  readonly domain?: string
  readonly touchedPaths?: ReadonlyArray<string>
  readonly labels?: ReadonlyArray<string>
}

export interface ComposeResult {
  readonly adopted: boolean
  readonly revision: Harness.Revision
  readonly previousRevisionID?: string
  readonly why: string
  readonly materialized?: HarnessMaterialize.Result
  readonly domain?: string
}

export interface RollbackResult {
  readonly revision: Harness.Revision
  readonly previousRevisionID?: string
  readonly materialized: HarnessMaterialize.Result
  readonly record: RollbackRecord
}

export interface Interface {
  readonly compose: (input: ComposeInput) => Effect.Effect<ComposeResult, Error>
  readonly rollback: (id: string, reason?: string) => Effect.Effect<RollbackResult, Error>
  readonly rollbacks: () => Effect.Effect<ReadonlyArray<RollbackRecord>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessCompose") {}

export function compareEvidence(
  candidate: Harness.Evidence,
  baseline?: Harness.Evidence,
): EvidenceComparison {
  const cPassed = candidate.testsPassed ?? 0
  const cFailed = candidate.testsFailed ?? 0
  const cErrors = candidate.toolErrors ?? 0
  const cSteps = candidate.steps ?? 0

  if (baseline === undefined) {
    if (cFailed > 0) {
      return {
        adopt: false,
        why: `Rejected: candidate has ${cFailed} failing test(s)`,
      }
    }
    return {
      adopt: true,
      why: `Adopted: initial revision (${cPassed} passing tests, ${cErrors} tool errors, ${cSteps} steps)`,
    }
  }

  const bPassed = baseline.testsPassed ?? 0
  const bFailed = baseline.testsFailed ?? 0
  const bErrors = baseline.toolErrors ?? 0
  const bSteps = baseline.steps ?? 0

  if (cPassed < bPassed || cFailed > bFailed) {
    return {
      adopt: false,
      why: `Rejected: candidate regressed tests (passed ${cPassed} vs ${bPassed}, failed ${cFailed} vs ${bFailed})`,
    }
  }

  if (cPassed > bPassed) {
    return {
      adopt: true,
      why: `Adopted: more passing tests (${cPassed} vs ${bPassed})`,
    }
  }

  if (cErrors < bErrors) {
    return {
      adopt: true,
      why: `Adopted: fewer tool errors (${cErrors} vs ${bErrors}) at ${cPassed} passing tests`,
    }
  }

  if (cErrors > bErrors) {
    return {
      adopt: false,
      why: `Kept baseline: candidate has more tool errors (${cErrors} vs ${bErrors})`,
    }
  }

  if (cSteps < bSteps) {
    return {
      adopt: true,
      why: `Adopted: fewer steps (${cSteps} vs ${bSteps}) at ${cPassed} passing tests and ${cErrors} tool errors`,
    }
  }

  if (cSteps > bSteps) {
    return {
      adopt: false,
      why: `Kept baseline: candidate took more steps (${cSteps} vs ${bSteps})`,
    }
  }

  return {
    adopt: false,
    why: `Kept baseline: tied on passing tests (${cPassed}), tool errors (${cErrors}), and steps (${cSteps})`,
  }
}

function summarizeChangedComponents(revision: Harness.Revision): string {
  const keys = Object.entries(revision.components)
    .filter(([, version]) => version !== undefined)
    .map(([key]) => key)
    .toSorted()
  return keys.length > 0 ? keys.join(", ") : "harness"
}

function mapStoreError(error: HarnessStore.DisabledError | HarnessStore.NotFoundError): DisabledError | NotFoundError {
  if (error._tag === "HarnessStore.DisabledError") return new DisabledError()
  return new NotFoundError({ id: error.id })
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const store = yield* HarnessStore.Service
    const materialize = yield* HarnessMaterialize.Service
    const experience = yield* HarnessExperience.Service
    const rollbacksPath = path.join(store.root, "rollbacks.jsonl")

    const requireEnabled = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("harness"))) return yield* new DisabledError()
    })

    const compose = Effect.fn("HarnessCompose.compose")(function* (input: ComposeInput) {
      yield* requireEnabled()
      const candidate = yield* store.get(input.candidateID)
      if (!candidate) return yield* new NotFoundError({ id: input.candidateID })

      const active = yield* store.active()
      const baselineID = input.baselineID ?? candidate.parent ?? active?.id
      const baseline = baselineID !== undefined ? yield* store.get(baselineID) : undefined
      const baselineEvidence = input.baselineEvidence ?? baseline?.evidence

      const decision = compareEvidence(input.candidateEvidence, baselineEvidence)
      if (!decision.adopt) {
        return {
          adopted: false,
          revision: candidate,
          ...(baseline ? { previousRevisionID: baseline.id } : {}),
          why: decision.why,
        }
      }

      const adopted = yield* store
        .adopt(candidate.id, {
          why: decision.why,
          evidence: input.candidateEvidence,
        })
        .pipe(Effect.mapError(mapStoreError))

      yield* store.activate(adopted.id).pipe(Effect.mapError(mapStoreError))

      const materialized = yield* materialize.materialize({ revisionID: adopted.id })

      const cue = input.cue ?? "harness_adoption"
      yield* experience.appendImprovementLesson({
        revisionID: adopted.id,
        whatChanged: summarizeChangedComponents(adopted),
        evidence: input.candidateEvidence,
        cue,
      })

      let domain: string | undefined
      if (
        input.domain !== undefined ||
        input.touchedPaths !== undefined ||
        input.labels !== undefined ||
        input.lesson !== undefined
      ) {
        domain = HarnessExperience.resolveDomain({
          domain: input.domain,
          touchedPaths: input.touchedPaths,
          labels: input.labels,
        })
        yield* experience.append(
          domain,
          new Harness.Experience({
            cue,
            lesson: input.lesson ?? decision.why,
            evidence: input.candidateEvidence,
            ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
          }),
        )
      }

      return {
        adopted: true,
        revision: adopted,
        ...(baseline ? { previousRevisionID: baseline.id } : {}),
        why: decision.why,
        materialized,
        ...(domain !== undefined ? { domain } : {}),
      }
    })

    const rollback = Effect.fn("HarnessCompose.rollback")(function* (id: string, reason?: string) {
      yield* requireEnabled()
      if (reason !== undefined && HarnessExperience.containsSecret(reason)) {
        return yield* new ValidationError({ message: "Rollback reason must not contain secrets" })
      }
      const previous = yield* store.active()
      const revision = yield* store.activate(id).pipe(Effect.mapError(mapStoreError))
      const materialized = yield* materialize.materialize({ revisionID: revision.id })

      const record = decodeRollbackRecord({
        timestamp: Date.now(),
        action: "rollback",
        targetRevisionID: revision.id,
        ...(previous ? { previousRevisionID: previous.id } : {}),
        ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
      })

      yield* Effect.promise(async () => {
        await fsPromises.mkdir(path.dirname(rollbacksPath), { recursive: true })
        await fsPromises.appendFile(rollbacksPath, JSON.stringify(encodeRollbackRecord(record)) + "\n")
      })

      return {
        revision,
        ...(previous ? { previousRevisionID: previous.id } : {}),
        materialized,
        record,
      }
    })

    const rollbacks = Effect.fn("HarnessCompose.rollbacks")(function* () {
      if (!(yield* flags.enabled("harness"))) return []
      return yield* Effect.promise(async () => {
        try {
          const raw = await fsPromises.readFile(rollbacksPath, "utf8")
          return raw
            .split(/\r?\n/u)
            .filter((line) => line.trim().length > 0)
            .map((line) => decodeRollbackRecord(JSON.parse(line)))
        } catch (error) {
          if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return []
          throw error
        }
      })
    })

    return Service.of({
      compose,
      rollback,
      rollbacks,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, HarnessExperience.node, HarnessMaterialize.node, HarnessStore.node],
})
