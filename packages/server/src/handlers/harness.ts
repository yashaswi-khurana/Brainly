import { Config } from "@opencode/core/config"
import { HarnessBootstrap } from "@opencode/core/harness/bootstrap"
import { HarnessCompose } from "@opencode/core/harness/compose"
import { Harness } from "@opencode/core/harness/index"
import { HarnessProbe } from "@opencode/core/harness/probe"
import { HarnessStore } from "@opencode/core/harness/store"
import { Harness as HarnessSchema } from "@opencode/schema/harness"
import { ForbiddenError, HarnessRevisionNotFoundError, InvalidRequestError } from "@opencode/protocol/errors"
import { SessionID } from "@opencode/schema/session-id"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const HarnessHandler = HttpApiBuilder.group(Api, "server.harness", (handlers) =>
  handlers
    .handle(
      "harness.status",
      Effect.fn(function* () {
        const service = yield* HarnessBootstrap.Service
        return yield* response(service.status())
      }),
    )
    .handle(
      "harness.bootstrap",
      Effect.fn(function* (ctx) {
        const service = yield* HarnessBootstrap.Service
        return yield* response(
          service.bootstrap({ force: ctx.payload.force }).pipe(
            Effect.catchTags({
              "HarnessBootstrap.DisabledError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
              "HarnessBootstrap.RunnerError": (error) => Effect.fail(new InvalidRequestError({ message: error.message })),
              "HarnessBootstrap.ValidationError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message })),
            }),
          ),
        )
      }),
    )
    .handle(
      "harness.revisions",
      Effect.fn(function* () {
        const store = yield* HarnessStore.Service
        return yield* response(
          Effect.gen(function* () {
            const [revisions, active] = yield* Effect.all([store.list(), store.active()], { concurrency: "unbounded" })
            const textEntries = yield* Effect.forEach(
              revisions,
              (rev) => store.readText(rev.id).pipe(Effect.map((text) => [rev.id, text] as const)),
              { concurrency: "unbounded" },
            )
            return {
              ...(active ? { active: active.id } : {}),
              revisions,
              texts: Object.fromEntries(textEntries),
            }
          }),
        )
      }),
    )
    .handle(
      "harness.rollback",
      Effect.fn(function* (ctx) {
        const compose = yield* HarnessCompose.Service
        return yield* response(
          compose.rollback(ctx.payload.id, ctx.payload.reason).pipe(
            Effect.map((result) => ({
              revision: result.revision,
              ...(result.previousRevisionID !== undefined ? { previousRevisionID: result.previousRevisionID } : {}),
            })),
            Effect.catchTags({
              "HarnessCompose.DisabledError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
              "HarnessExperience.DisabledError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
              "HarnessCompose.NotFoundError": (error) =>
                Effect.fail(new HarnessRevisionNotFoundError({ revisionID: error.id, message: error.message })),
              "HarnessCompose.ValidationError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message })),
              "HarnessExperience.ValidationError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message })),
              "HarnessExperience.SecretDetectedError": (error) =>
                Effect.fail(new InvalidRequestError({ message: error.message })),
            }),
          ),
        )
      }),
    )
    .handle(
      "harness.mode.get",
      Effect.fn(function* () {
        const config = yield* Config.Service
        const store = yield* HarnessStore.Service
        return yield* response(
          Effect.gen(function* () {
            const [entries, override] = yield* Effect.all([config.entries(), store.readModeOverride()], {
              concurrency: "unbounded",
            })
            const current = Config.latest(entries, "harness")
            return {
              mode: override ?? current?.mode ?? "off",
              budgets: current?.budgets ?? new HarnessSchema.Budgets(HarnessProbe.DEFAULT_PROBE_BUDGETS),
            }
          }),
        )
      }),
    )
    .handle(
      "harness.mode.set",
      Effect.fn(function* (ctx) {
        const config = yield* Config.Service
        const store = yield* HarnessStore.Service
        return yield* response(
          Effect.gen(function* () {
            yield* store
              .writeModeOverride(ctx.payload.mode)
              .pipe(Effect.catchTag("HarnessStore.DisabledError", (error) => Effect.fail(new ForbiddenError({ message: error.message }))))
            const entries = yield* config.entries()
            const current = Config.latest(entries, "harness")
            const budgets = current?.budgets ?? new HarnessSchema.Budgets(HarnessProbe.DEFAULT_PROBE_BUDGETS)
            return {
              mode: ctx.payload.mode,
              budgets,
            }
          }),
        )
      }),
    )
    .handle(
      "harness.improve",
      Effect.fn(function* (ctx) {
        const config = yield* Config.Service
        const store = yield* HarnessStore.Service
        const harness = yield* Harness.Service
        return yield* response(
          Effect.gen(function* () {
            const [entries, override] = yield* Effect.all([config.entries(), store.readModeOverride()], {
              concurrency: "unbounded",
            })
            const mode = override ?? Config.latest(entries, "harness")?.mode ?? "off"
            if (mode === "off") {
              return yield* new InvalidRequestError({
                message: "Harness mode is 'off'; set mode to 'suggest' or 'probe' before running",
              })
            }

            let signal = ctx.payload.signal
            if (!signal && ctx.payload.sessionID) {
              const detected = yield* harness.signals(SessionID.make(ctx.payload.sessionID))
              signal = detected[0]
            }
            if (!signal) {
              return yield* new InvalidRequestError({
                message: ctx.payload.sessionID
                  ? `No harness signals found for session: ${ctx.payload.sessionID}`
                  : "Either signal or sessionID is required",
              })
            }

            const candidate = yield* harness.propose({ signal }).pipe(
              Effect.catchTags({
                "HarnessPropose.DisabledError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
                "HarnessPropose.NotFoundError": (error) =>
                  Effect.fail(new HarnessRevisionNotFoundError({ revisionID: error.id, message: error.message })),
                "HarnessPropose.RunnerError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                "HarnessPropose.ValidationError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                "HarnessPropose.BudgetExceededError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
                "HarnessPropose.SecretDetectedError": (error) =>
                  Effect.fail(new InvalidRequestError({ message: error.message })),
              }),
            )

            const evidence =
              mode === "probe"
                ? yield* harness
                    .probe({
                      revisionID: candidate.revision.id,
                      instruction: `Verify candidate harness revision ${candidate.revision.id}`,
                    })
                    .pipe(
                      Effect.catchTags({
                        "HarnessProbe.DisabledError": (error) =>
                          Effect.fail(new ForbiddenError({ message: error.message })),
                        "HarnessProbe.ModeDisallowedError": (error) =>
                          Effect.fail(new InvalidRequestError({ message: error.message })),
                        "HarnessProbe.NotFoundError": (error) =>
                          Effect.fail(new HarnessRevisionNotFoundError({ revisionID: error.id, message: error.message })),
                        "HarnessProbe.BudgetExceededError": (error) =>
                          Effect.fail(new InvalidRequestError({ message: error.message })),
                        "HarnessProbe.WorktreeError": (error) =>
                          Effect.fail(new InvalidRequestError({ message: error.message })),
                        "HarnessProbe.RunnerError": (error) =>
                          Effect.fail(new InvalidRequestError({ message: error.message })),
                      }),
                    )
                : undefined

            return {
              revision: candidate.revision,
              changedComponents: candidate.changedComponents,
              diff: candidate.diff,
              adopted: false as const,
              probed: mode === "probe",
              ...(evidence !== undefined ? { evidence } : {}),
              tokens: candidate.tokens,
              durationMs: candidate.durationMs,
            }
          }),
        )
      }),
    ),
)
