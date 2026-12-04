import { Harness } from "@opencode/schema/harness"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ForbiddenError, InvalidRequestError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const BootstrapPayload = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "Harness.BootstrapPayload" })

export const HarnessGroup = HttpApiGroup.make("server.harness")
  .add(
    HttpApiEndpoint.get("harness.status", "/api/experimental/harness/status", {
      query: LocationQuery,
      success: Location.response(Harness.BootstrapReport),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.status",
          summary: "Get harness bootstrap status",
          description:
            "Return the environment and harness bootstrap state for this location. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("harness.bootstrap", "/api/experimental/harness/bootstrap", {
      query: LocationQuery,
      payload: BootstrapPayload,
      success: Location.response(Harness.BootstrapReport),
      error: [ForbiddenError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.bootstrap",
          summary: "Bootstrap project environment and harness",
          description:
            "Stage, verify, and request approval for an environment manifest and initial harness revision 0. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "harness",
      description: "Experimental harness bootstrap routes. Experimental: may change without compatibility guarantees.",
    }),
  )
