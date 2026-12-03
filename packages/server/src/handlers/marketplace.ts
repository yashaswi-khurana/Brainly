import { Marketplace } from "@opencode/core/marketplace"
import type { MarketplaceInstaller } from "@opencode/core/marketplace/installer"
import type { MarketplaceSources } from "@opencode/core/marketplace/sources"
import {
  ForbiddenError,
  MarketplaceInstallConflictError,
  MarketplaceIntegrityError,
  MarketplaceInvalidItemError,
  MarketplaceItemNotFoundError,
  MarketplaceSourceError,
  MarketplaceUnsupportedTypeError,
} from "@opencode/protocol/errors"
import type { Marketplace as MarketplaceSchema } from "@opencode/schema/marketplace"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

function sanitizeUrl(raw: string): string {
  if (!URL.canParse(raw)) return "invalid-url"
  const parsed = new URL(raw)
  return `${parsed.origin}${parsed.pathname}`
}

function sanitizeGitRepository(repository: string): string {
  if (URL.canParse(repository) && /^https?:/i.test(new URL(repository).protocol)) {
    return sanitizeUrl(repository)
  }
  if (repository.startsWith("git@") || repository.startsWith("ssh://")) {
    return repository.replace(/\/\/[^@/]+@/, "//")
  }
  return "local"
}

function sanitizeSource(source: MarketplaceSources.Source): MarketplaceSchema.SourceInfo {
  switch (source.type) {
    case "bundled":
      return { type: "bundled" }
    case "local":
      return { type: "local" }
    case "http":
      return { type: "http", url: sanitizeUrl(source.url) }
    case "git":
      return {
        type: "git",
        repository: sanitizeGitRepository(source.repository),
        ...(source.ref !== undefined ? { ref: source.ref } : {}),
      }
  }
}

function sanitizePreview(preview: MarketplaceInstaller.Preview): MarketplaceSchema.Preview {
  return {
    id: preview.id,
    type: preview.type,
    name: preview.name,
    description: preview.description,
    ...(preview.files !== undefined ? { files: preview.files } : {}),
    ...(preview.permissions !== undefined ? { permissions: preview.permissions } : {}),
    ...(preview.command !== undefined ? { command: preview.command } : {}),
    ...(preview.urlHost !== undefined ? { urlHost: preview.urlHost } : {}),
    ...(preview.env !== undefined ? { env: preview.env } : {}),
    ...(preview.headers !== undefined ? { headers: preview.headers } : {}),
    ...(preview.spec !== undefined ? { spec: preview.spec } : {}),
    ...(preview.version !== undefined ? { version: preview.version } : {}),
    ...(preview.entrypoints !== undefined ? { entrypoints: preview.entrypoints } : {}),
    ...(preview.riskSummary !== undefined ? { riskSummary: preview.riskSummary } : {}),
  }
}

const mapMarketplaceErrors = <A, R>(effect: Effect.Effect<A, Marketplace.Error, R>) =>
  effect.pipe(
    Effect.catchTags({
      "Marketplace.DisabledError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
      "Marketplace.PolicyDeniedError": (error) => Effect.fail(new ForbiddenError({ message: error.message })),
      "Marketplace.NotFoundError": (error) =>
        Effect.fail(
          new MarketplaceItemNotFoundError({ id: error.id, version: error.version, message: error.message }),
        ),
      "Marketplace.InstallConflictError": (error) =>
        Effect.fail(
          new MarketplaceInstallConflictError({
            id: error.id,
            installedVersion: error.installedVersion,
            requestedVersion: error.requestedVersion,
            message: error.message,
          }),
        ),
      "Marketplace.SourceError": () =>
        Effect.fail(new MarketplaceSourceError({ message: "Failed to load marketplace source" })),
      "Marketplace.IntegrityMismatchError": (error) =>
        Effect.fail(
          new MarketplaceIntegrityError({
            subject: error.subject,
            expected: error.expected,
            actual: error.actual,
            message: error.message,
          }),
        ),
      "Marketplace.InvalidItemError": (error) =>
        Effect.fail(new MarketplaceInvalidItemError({ id: error.id, message: error.message })),
      "Marketplace.UnsupportedTypeError": (error) =>
        Effect.fail(new MarketplaceUnsupportedTypeError({ type: error.type, message: error.message })),
    }),
  )

export const MarketplaceHandler = HttpApiBuilder.group(Api, "server.marketplace", (handlers) =>
  handlers
    .handle(
      "marketplace.sources",
      Effect.fn(function* () {
        const service = yield* Marketplace.Service
        return yield* response(mapMarketplaceErrors(service.sources().pipe(Effect.map((list) => list.map(sanitizeSource)))))
      }),
    )
    .handle(
      "marketplace.search",
      Effect.fn(function* (ctx) {
        const service = yield* Marketplace.Service
        return yield* response(
          mapMarketplaceErrors(service.search({ query: ctx.query.query, type: ctx.query.type })),
        )
      }),
    )
    .handle(
      "marketplace.installed",
      Effect.fn(function* () {
        const service = yield* Marketplace.Service
        return yield* response(mapMarketplaceErrors(service.list()))
      }),
    )
    .handle(
      "marketplace.preview",
      Effect.fn(function* (ctx) {
        const service = yield* Marketplace.Service
        return yield* response(
          mapMarketplaceErrors(
            service
              .resolve(ctx.params.id, ctx.query.version)
              .pipe(Effect.flatMap((item) => service.preview(item, ctx.query.scope))),
          ).pipe(Effect.map(sanitizePreview)),
        )
      }),
    )
    .handle(
      "marketplace.install",
      Effect.fn(function* (ctx) {
        const service = yield* Marketplace.Service
        return yield* response(
          mapMarketplaceErrors(
            service
              .resolve(ctx.payload.id, ctx.payload.version)
              .pipe(Effect.flatMap((item) => service.install(item, { scope: ctx.payload.scope }))),
          ),
        )
      }),
    )
    .handle(
      "marketplace.remove",
      Effect.fn(function* (ctx) {
        const service = yield* Marketplace.Service
        yield* mapMarketplaceErrors(service.remove(ctx.payload.id, ctx.payload.scope))
        return HttpApiSchema.NoContent.make()
      }),
    ),
)
