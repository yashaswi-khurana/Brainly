import {
  isForbiddenError,
  isMarketplaceInstallConflictError,
  isMarketplaceIntegrityError,
  isMarketplaceInvalidItemError,
  isMarketplaceItemNotFoundError,
  isMarketplaceSourceError,
  isMarketplaceUnsupportedTypeError,
  OpenCode,
  type MarketplaceInstall,
  type MarketplaceInstallScope,
  type MarketplaceItemInfo,
  type MarketplacePreview,
  type MarketplaceSourceInfo,
} from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { confirm, isCancel } from "@clack/prompts"
import { Effect } from "effect"
import { EOL } from "node:os"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

export const ensureMarketplaceClient = Effect.fn("cli.marketplace.client")(function* () {
  const server = yield* ServerConnection.resolve()
  return OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
})

export function locationQuery() {
  return { directory: process.cwd() }
}

export function resolveScope(global: boolean): MarketplaceInstallScope {
  return global ? "global" : "project"
}

export const confirmAction = Effect.fn("cli.marketplace.confirm")(function* (message: string, yes: boolean) {
  if (yes) return true
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write("Confirmation required. Re-run with --yes in non-interactive mode." + EOL)
    process.exitCode = 2
    return false
  }
  const accepted = yield* Effect.tryPromise({
    try: () => confirm({ message, initialValue: false }),
    catch: (cause) => cause,
  })
  if (isCancel(accepted) || !accepted) {
    process.stderr.write("Cancelled." + EOL)
    process.exitCode = 2
    return false
  }
  return true
})

export function formatSearchResults(items: ReadonlyArray<MarketplaceItemInfo>): string {
  if (items.length === 0) return "No marketplace items found."
  const idWidth = Math.max(...items.map((item) => item.id.length))
  const typeWidth = Math.max(...items.map((item) => item.type.length))
  const versionWidth = Math.max(...items.map((item) => item.version.length))
  return items
    .map(
      (item) =>
        `${item.id.padEnd(idWidth)}  ${item.type.padEnd(typeWidth)}  ${item.version.padEnd(versionWidth)}  ${item.description}`,
    )
    .join(EOL)
}

export function formatPreview(preview: MarketplacePreview, scope: MarketplaceInstallScope): string {
  const commands = unique([...(preview.permissions?.commands ?? []), ...(preview.command ? [preview.command.join(" ")] : [])])
  const hosts = unique([...(preview.urlHost ? [preview.urlHost] : []), ...(preview.permissions?.network ?? [])])
  const envNames = unique([...(preview.permissions?.env ?? []), ...(preview.env ?? [])])
  const files = unique([...(preview.files ?? []), ...(preview.permissions?.filesystem ?? [])])

  const lines = [
    `Item: ${preview.id}${preview.version ? `@${preview.version}` : ""} (${preview.type}, scope: ${scope})`,
    `Description: ${preview.description}`,
    `Permissions:`,
    `  commands: ${commands.length ? commands.join(", ") : "none"}`,
    `  hosts: ${hosts.length ? hosts.join(", ") : "none"}`,
    `  env: ${envNames.length ? envNames.join(", ") : "none"}`,
    `  files: ${files.length ? files.join(", ") : "none"}`,
  ]
  if (preview.riskSummary) lines.push(`Risk: ${preview.riskSummary}`)
  return lines.join(EOL)
}

export function formatInstallEntry(entry: MarketplaceInstall): string {
  return [
    `Installed ${entry.id}@${entry.version} (${entry.type})`,
    `  scope: ${entry.scope}`,
    `  integrity: ${entry.integrity}`,
    `  installedAt: ${new Date(entry.installedAt).toISOString()}`,
  ].join(EOL)
}

export function formatInstalledList(items: ReadonlyArray<MarketplaceInstall>): string {
  if (items.length === 0) return "No marketplace items installed."
  const idWidth = Math.max(...items.map((item) => item.id.length))
  const typeWidth = Math.max(...items.map((item) => item.type.length))
  const versionWidth = Math.max(...items.map((item) => item.version.length))
  return items
    .map(
      (item) =>
        `${item.id.padEnd(idWidth)}  ${item.type.padEnd(typeWidth)}  ${item.version.padEnd(versionWidth)}  ${item.scope}`,
    )
    .join(EOL)
}

export function formatSourcesList(sources: ReadonlyArray<MarketplaceSourceInfo>): string {
  if (sources.length === 0) return "No marketplace sources configured."
  return sources
    .map((source) => {
      switch (source.type) {
        case "bundled":
          return "bundled"
        case "local":
          return "local"
        case "http":
          return `http  ${source.url}`
        case "git":
          return `git   ${source.repository}${source.ref ? `#${source.ref}` : ""}`
      }
    })
    .join(EOL)
}

export function formatMarketplaceError(error: unknown): string {
  if (isForbiddenError(error)) {
    return error.message
  }
  if (isMarketplaceItemNotFoundError(error)) {
    return error.message
  }
  if (isMarketplaceInstallConflictError(error)) {
    return error.message
  }
  if (isMarketplaceSourceError(error)) {
    return error.message
  }
  if (isMarketplaceIntegrityError(error)) {
    return error.message
  }
  if (isMarketplaceInvalidItemError(error)) {
    return error.message
  }
  if (isMarketplaceUnsupportedTypeError(error)) {
    return error.message
  }
  return errorMessage(error)
}

export function reportMarketplaceError(error: unknown) {
  return Effect.sync(() => {
    process.stderr.write(formatMarketplaceError(error) + EOL)
    process.exitCode = 1
  })
}

function unique(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)]
}
