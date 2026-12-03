export * as MarketplaceMcp from "./mcp.js"

import path from "path"
import { isDeepStrictEqual } from "node:util"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Marketplace } from "@opencode/schema/marketplace"
import type { ServerConfig } from "@opencode/schema/mcp"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Config } from "../config.js"
import { ConfigDiscovery } from "../config/discovery.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { AbsolutePath } from "../schema.js"
import { SkillDiscovery } from "../skill/discovery.js"
import { MarketplaceInstaller } from "./installer.js"
import { MarketplaceIntegrity } from "./integrity.js"
import { MarketplaceSources } from "./sources.js"

const decodeServer = Schema.decodeUnknownEffect(ConfigMCP.Server, { onExcessProperty: "error" })
const encodeServer = Schema.encodeSync(ConfigMCP.Server)

const resolveConfigTarget = Effect.fn("MarketplaceMcp.resolveConfigTarget")(function* (
  id: Marketplace.ID,
  scope: Marketplace.InstallScope,
) {
  if (!SkillDiscovery.isSafeSegment(id)) {
    return yield* new MarketplaceInstaller.InvalidItemError({ id, reason: "unsafe mcp server id" })
  }
  if (scope === "global") {
    const global = yield* Global.Service
    return AbsolutePath.make(path.join(global.config, "opencode.json"))
  }
  const overlay = yield* ConfigDiscovery.overlay()
  if (!overlay) {
    return yield* new MarketplaceInstaller.InvalidItemError({
      id,
      reason: "project overlay directory is unavailable for the global project",
    })
  }
  return AbsolutePath.make(path.join(overlay.path, "opencode.json"))
})

const fetchServerBytes = Effect.fn("MarketplaceMcp.fetchServerBytes")(function* (item: Marketplace.Item) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const http = yield* HttpClient.HttpClient
  const source = item.source
  if (source.type === "npm") {
    return yield* new MarketplaceInstaller.SourceError({
      source: source.package,
      message: "npm sources are not supported for mcp server config payloads",
    })
  }
  if (source.type === "http") {
    const url = source.base.endsWith(".json")
      ? source.base
      : new URL("mcp.json", source.base.endsWith("/") ? source.base : `${source.base}/`).href
    const buffer = yield* HttpClientRequest.get(url).pipe(
      http.pipe(HttpClient.filterStatusOk).execute,
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: url,
            message: `Failed to fetch MCP server config ${url}`,
            cause,
          }),
      ),
    )
    return new Uint8Array(buffer)
  }
  const root =
    source.type === "git"
      ? yield* MarketplaceSources.ensureGitCache(source.repository, source.ref)
      : (() => {
          const expanded = source.path.startsWith("~/") ? path.join(global.home, source.path.slice(2)) : source.path
          return path.isAbsolute(expanded) ? expanded : path.resolve(location.directory, expanded)
        })()
  const file = (yield* fs.isDir(root)) ? path.join(root, "mcp.json") : root
  return yield* fs.readFile(file).pipe(
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.SourceError({
          source: file,
          message: `Failed to read MCP server config ${file}`,
          cause,
        }),
    ),
  )
})

const loadServerConfig = Effect.fn("MarketplaceMcp.loadServerConfig")(function* (item: Marketplace.Item) {
  const bytes = yield* fetchServerBytes(item)
  yield* MarketplaceIntegrity.verify(bytes, item.integrity, item.id)
  const raw = yield* Effect.try({
    try: () => JSON.parse(new TextDecoder().decode(bytes)) as unknown,
    catch: (cause) =>
      new MarketplaceInstaller.InvalidItemError({
        id: item.id,
        reason: `invalid JSON in MCP server config: ${String(cause)}`,
      }),
  })
  return yield* decodeServer(raw).pipe(
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.InvalidItemError({
          id: item.id,
          reason: `invalid MCP server config shape: ${cause.message}`,
        }),
    ),
  )
})

const assertAllowedByPolicy = Effect.fn("MarketplaceMcp.assertAllowedByPolicy")(function* (id: Marketplace.ID) {
  const config = yield* Config.Service
  const policies = ManagedPolicy.statements(yield* config.entries())
  const matched = ManagedPolicy.match(policies, "mcp.use", id)
  if (matched?.effect !== "deny") return
  return yield* new MarketplaceInstaller.PolicyDeniedError({
    id,
    action: "mcp.use",
    reason: matched.message,
  })
})

function summarizeServer(server: ServerConfig, item: Marketplace.Item) {
  if (server.type === "local") {
    const env = [...new Set([...Object.keys(server.environment ?? {}), ...(item.permissions?.env ?? [])])]
    const cmd = server.command[0] ?? "unknown"
    const envNote = env.length > 0 ? ` with env vars [${env.join(", ")}]` : ""
    return {
      command: server.command,
      env,
      riskSummary: `Runs local command "${cmd}"${envNote}.`,
    }
  }
  const urlHost = URL.canParse(server.url) ? new URL(server.url).host : server.url
  const headers = Object.keys(server.headers ?? {})
  const env = [...(item.permissions?.env ?? [])]
  const headerNote = headers.length > 0 ? ` sending headers [${headers.join(", ")}]` : ""
  return {
    urlHost,
    env,
    headers,
    riskSummary: `Connects to remote host "${urlHost}"${headerNote}.`,
  }
}

function readExistingServer(text: string, id: string): unknown {
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  const mcp = (parsed as Record<string, unknown>).mcp
  if (typeof mcp !== "object" || mcp === null || Array.isArray(mcp)) return undefined
  const servers = (mcp as Record<string, unknown>).servers
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return undefined
  return (servers as Record<string, unknown>)[id]
}

const writeConfig = Effect.fn("MarketplaceMcp.writeConfig")(function* (file: AbsolutePath, nextText: string) {
  const fs = yield* FSUtil.Service
  const temp = `${file}.tmp-${crypto.randomUUID()}`
  yield* fs.writeWithDirs(temp, nextText).pipe(
    Effect.andThen(fs.rename(temp, file)),
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.SourceError({
          source: file,
          message: `Failed to write config file ${file}`,
          cause,
        }),
    ),
    Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
  )
})

export const installer: MarketplaceInstaller.Installer = {
  install: Effect.fn("MarketplaceMcp.install")(function* (input) {
    const fs = yield* FSUtil.Service
    yield* assertAllowedByPolicy(input.item.id)
    const target = yield* resolveConfigTarget(input.item.id, input.scope)
    const server = yield* loadServerConfig(input.item)
    const encoded = encodeServer(server)

    const exists = yield* fs.exists(target).pipe(Effect.orDie)
    const text = exists
      ? yield* fs.readFileString(target).pipe(
          Effect.mapError(
            (cause) =>
              new MarketplaceInstaller.SourceError({
                source: target,
                message: `Failed to read config file ${target}`,
                cause,
              }),
          ),
        )
      : "{}\n"

    const existing = readExistingServer(text, input.item.id)
    if (existing !== undefined) {
      if (isDeepStrictEqual(existing, encoded)) return
      if (!input.update) {
        return yield* new MarketplaceInstaller.InstallConflictError({
          id: input.item.id,
          installedVersion: "configured",
          requestedVersion: input.item.version,
        })
      }
    }

    const edits = modify(text, ["mcp", "servers", input.item.id], encoded, {
      formattingOptions: { tabSize: 2, insertSpaces: true },
    })
    const updated = applyEdits(text, edits)
    yield* writeConfig(target, updated.endsWith("\n") ? updated : `${updated}\n`)
  }),

  remove: Effect.fn("MarketplaceMcp.remove")(function* (input) {
    const fs = yield* FSUtil.Service
    const target = yield* resolveConfigTarget(input.id, input.scope)
    if (!(yield* fs.exists(target).pipe(Effect.orDie))) return
    const text = yield* fs.readFileString(target).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: target,
            message: `Failed to read config file ${target}`,
            cause,
          }),
      ),
    )
    if (readExistingServer(text, input.id) === undefined) return
    const edits = modify(text, ["mcp", "servers", input.id], undefined, {
      formattingOptions: { tabSize: 2, insertSpaces: true },
    })
    const updated = applyEdits(text, edits)
    yield* writeConfig(target, updated)
  }),

  preview: Effect.fn("MarketplaceMcp.preview")(function* (item, scope = "project") {
    const target = yield* resolveConfigTarget(item.id, scope)
    const server = yield* loadServerConfig(item)
    const summary = summarizeServer(server, item)
    return {
      id: item.id,
      type: item.type,
      name: item.name,
      description: item.description,
      target,
      permissions: item.permissions,
      ...summary,
    }
  }),
}
