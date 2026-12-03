import { Location } from "@opencode/schema/location"
import { Marketplace } from "@opencode/schema/marketplace"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import {
  ForbiddenError,
  MarketplaceInstallConflictError,
  MarketplaceIntegrityError,
  MarketplaceInvalidItemError,
  MarketplaceItemNotFoundError,
  MarketplaceSourceError,
  MarketplaceUnsupportedTypeError,
} from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const MarketplaceErrors = [
  ForbiddenError,
  MarketplaceItemNotFoundError,
  MarketplaceInstallConflictError,
  MarketplaceSourceError,
  MarketplaceIntegrityError,
  MarketplaceInvalidItemError,
  MarketplaceUnsupportedTypeError,
]

const SearchQuery = Schema.Struct({
  ...LocationQuery.fields,
  query: Schema.optional(Schema.String).annotateKey({
    description: "Optional search query matching id, name, description, or tags.",
  }),
  type: Schema.optional(Marketplace.ItemType).annotateKey({
    description: "Optional marketplace item type filter.",
  }),
}).annotate({ identifier: "Marketplace.SearchQuery" })

const PreviewQuery = Schema.Struct({
  ...LocationQuery.fields,
  version: Schema.optional(Schema.String).annotateKey({
    description: "Optional version to preview; defaults to the newest available version.",
  }),
  scope: Schema.optional(Marketplace.InstallScope).annotateKey({
    description: "Optional install scope to preview; defaults to project.",
  }),
}).annotate({ identifier: "Marketplace.PreviewQuery" })

const InstallPayload = Schema.Struct({
  id: Marketplace.ID,
  version: Schema.optional(Schema.String),
  scope: Marketplace.InstallScope,
}).annotate({ identifier: "Marketplace.InstallPayload" })

const RemovePayload = Schema.Struct({
  id: Marketplace.ID,
  scope: Marketplace.InstallScope,
}).annotate({ identifier: "Marketplace.RemovePayload" })

export const MarketplaceGroup = HttpApiGroup.make("server.marketplace")
  .add(
    HttpApiEndpoint.get("marketplace.sources", "/api/experimental/marketplace/sources", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Marketplace.SourceInfo)),
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.sources",
          summary: "List marketplace sources",
          description:
            "List configured marketplace sources for the requested location. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("marketplace.search", "/api/experimental/marketplace/search", {
      query: SearchQuery,
      success: Location.response(Schema.Array(Marketplace.ItemInfo)),
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.search",
          summary: "Search marketplace",
          description:
            "Search configured marketplace sources for items. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("marketplace.installed", "/api/experimental/marketplace/installed", {
      query: LocationQuery,
      success: Location.response(Schema.Array(Marketplace.Install)),
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.installed",
          summary: "List installed marketplace items",
          description:
            "List marketplace items installed in global and project scopes. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.get("marketplace.preview", "/api/experimental/marketplace/preview/:id", {
      params: { id: Marketplace.ID },
      query: PreviewQuery,
      success: Location.response(Marketplace.Preview),
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.preview",
          summary: "Preview marketplace item",
          description:
            "Resolve a marketplace item and preview its installation details. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("marketplace.install", "/api/experimental/marketplace/install", {
      query: LocationQuery,
      payload: InstallPayload,
      success: Location.response(Marketplace.Install),
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.install",
          summary: "Install marketplace item",
          description:
            "Resolve and install a marketplace item into the requested scope. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .add(
    HttpApiEndpoint.post("marketplace.remove", "/api/experimental/marketplace/remove", {
      query: LocationQuery,
      payload: RemovePayload,
      success: HttpApiSchema.NoContent,
      error: MarketplaceErrors,
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.marketplace.remove",
          summary: "Remove marketplace item",
          description:
            "Remove an installed marketplace item from the requested scope. Experimental: may change without compatibility guarantees.",
          transform: (operation) => ({ ...operation, tags: ["experimental"] }),
        }),
      ),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "marketplace",
      description: "Experimental marketplace routes. Experimental: may change without compatibility guarantees.",
    }),
  )
