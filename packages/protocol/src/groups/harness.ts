import { Harness } from "@opencode/schema/harness"
import { Location } from "@opencode/schema/location"
import { NonNegativeInt } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { ForbiddenError, HarnessRevisionNotFoundError, InvalidRequestError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const BootstrapPayload = Schema.Struct({
  force: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "Harness.BootstrapPayload" })

const RevisionsResponse = Schema.Struct({
  active: Schema.optional(Schema.NonEmptyString),
  revisions: Schema.Array(Harness.RevisionBase),
  texts: Schema.optional(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
}).annotate({ identifier: "Harness.RevisionsResponse" })

const RollbackPayload = Schema.Struct({
  id: Schema.NonEmptyString,
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "Harness.RollbackPayload" })

const RollbackResponse = Schema.Struct({
  revision: Harness.RevisionBase,
  previousRevisionID: Schema.optional(Schema.NonEmptyString),
}).annotate({ identifier: "Harness.RollbackResponse" })

const ModeResponse = Schema.Struct({
  mode: Harness.Mode,
  budgets: Harness.Budgets,
}).annotate({ identifier: "Harness.ModeResponse" })

const SetModePayload = Schema.Struct({
  mode: Harness.Mode,
}).annotate({ identifier: "Harness.SetModePayload" })

const ImprovePayload = Schema.Struct({
  signal: Schema.optional(Harness.Signal),
  sessionID: Schema.optional(Schema.NonEmptyString),
}).annotate({ identifier: "Harness.ImprovePayload" })

const ImproveResponse = Schema.Struct({
  revision: Harness.RevisionBase,
  changedComponents: Schema.Array(Harness.Component),
  diff: Schema.String,
  adopted: Schema.Literal(false),
  probed: Schema.Boolean,
  evidence: Schema.optional(Harness.Evidence),
  tokens: NonNegativeInt,
  durationMs: NonNegativeInt,
}).annotate({ identifier: "Harness.ImproveResponse" })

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
  .add(
    HttpApiEndpoint.get("harness.revisions", "/api/experimental/harness/revisions", {
      query: LocationQuery,
      success: Location.response(RevisionsResponse),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.revisions",
          summary: "List harness revisions",
          description:
            "List retained harness revisions, the active revision ID, and revision component texts. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("harness.rollback", "/api/experimental/harness/rollback", {
      query: LocationQuery,
      payload: RollbackPayload,
      success: Location.response(RollbackResponse),
      error: [ForbiddenError, HarnessRevisionNotFoundError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.rollback",
          summary: "Rollback active harness revision",
          description:
            "Activate and materialize a retained harness revision and record the rollback action. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("harness.mode.get", "/api/experimental/harness/mode", {
      query: LocationQuery,
      success: Location.response(ModeResponse),
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.mode.get",
          summary: "Get harness optimization mode",
          description:
            "Return the current harness optimization mode and budgets. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("harness.mode.set", "/api/experimental/harness/mode", {
      query: LocationQuery,
      payload: SetModePayload,
      success: Location.response(ModeResponse),
      error: [ForbiddenError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.mode.set",
          summary: "Set harness optimization mode",
          description:
            "Update the harness optimization mode (off, suggest, or probe). Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("harness.improve", "/api/experimental/harness/improve", {
      query: LocationQuery,
      payload: ImprovePayload,
      success: Location.response(ImproveResponse),
      error: [ForbiddenError, HarnessRevisionNotFoundError, InvalidRequestError],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.harness.improve",
          summary: "Propose a candidate harness revision",
          description:
            "Propose a candidate harness revision (and probe it only when mode is probe) without adopting it. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "harness",
      description: "Experimental harness routes. Experimental: may change without compatibility guarantees.",
    }),
  )
