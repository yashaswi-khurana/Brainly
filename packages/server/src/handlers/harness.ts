import { HarnessBootstrap } from "@opencode/core/harness/bootstrap"
import { ForbiddenError, InvalidRequestError } from "@opencode/protocol/errors"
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
    ),
)
