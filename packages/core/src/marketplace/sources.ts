export * as MarketplaceSources from "./sources.js"

import path from "path"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Hash } from "@opencode/util/hash"
import type { Entry } from "@opencode/schema/config"
import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { MarketplaceInstaller } from "./installer.js"

export const bundledIndex: Marketplace.Index = {
  schemaVersion: 1,
  items: [],
}

export type Source =
  | { readonly type: "bundled" }
  | { readonly type: "http"; readonly url: string }
  | { readonly type: "git"; readonly repository: string; readonly ref?: string }
  | { readonly type: "local"; readonly path: AbsolutePath }

const decodeIndex = Schema.decodeUnknownEffect(Marketplace.Index)

export function sourceKey(source: Source): string {
  switch (source.type) {
    case "bundled":
      return "bundled"
    case "http":
      return `http:${source.url}`
    case "git":
      return `git:${source.repository}#${source.ref ?? ""}`
    case "local":
      return `local:${source.path}`
  }
}

export function parseSource(raw: string, location: Location.Interface, global: Global.Interface): Source {
  if (raw.startsWith("git+")) {
    const [repository, ref] = raw.slice(4).split("#", 2)
    return { type: "git", repository, ...(ref ? { ref } : {}) }
  }
  if (raw.startsWith("git@") || raw.startsWith("ssh://")) {
    const [repository, ref] = raw.split("#", 2)
    return { type: "git", repository, ...(ref ? { ref } : {}) }
  }
  if (URL.canParse(raw) && /^https?:$/i.test(new URL(raw).protocol)) {
    const [urlPart, ref] = raw.split("#", 2)
    if (urlPart.endsWith(".git")) return { type: "git", repository: urlPart, ...(ref ? { ref } : {}) }
    return { type: "http", url: raw }
  }
  const expanded = raw.startsWith("~/") ? path.join(global.home, raw.slice(2)) : raw
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(location.directory, expanded)
  return { type: "local", path: AbsolutePath.make(resolved) }
}

export function configuredSources(
  entries: readonly Entry[],
  location: Location.Interface,
  global: Global.Interface,
): Source[] {
  const seen = new Set<string>(["bundled"])
  const result: Source[] = [{ type: "bundled" }]
  for (const entry of entries) {
    if (entry.type !== "document") continue
    for (const raw of entry.info.marketplace?.sources ?? []) {
      const parsed = parseSource(raw, location, global)
      const key = sourceKey(parsed)
      if (seen.has(key)) continue
      seen.add(key)
      result.push(parsed)
    }
  }
  return result
}

export function gitCacheDir(global: Global.Interface, repository: string, ref?: string): AbsolutePath {
  const key = `${repository}\0${ref ?? ""}`
  return AbsolutePath.make(path.join(global.cache, "marketplace", Hash.fast(key)))
}

export const ensureGitCache = Effect.fn("MarketplaceSources.ensureGitCache")(function* (
  repository: string,
  ref?: string,
  refresh = false,
) {
  const fs = yield* FSUtil.Service
  const git = yield* Git.Service
  const global = yield* Global.Service
  const target = gitCacheDir(global, repository, ref)
  const existing = yield* git.repo.discover(target)
  if (existing && !refresh) return target

  if (existing && refresh) {
    yield* git.sync.fetchRemotes(existing).pipe(
      Effect.andThen(
        ref
          ? git.sync.resetHard(existing, ref)
          : git.history
              .defaultRemoteBranch(existing)
              .pipe(Effect.flatMap((branch) => (branch ? git.sync.resetHard(existing, branch) : Effect.void))),
      ),
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: repository,
            message: `Failed to update git marketplace cache for ${repository}`,
            cause,
          }),
      ),
    )
    return target
  }

  const temp = AbsolutePath.make(`${target}.tmp-${crypto.randomUUID()}`)
  yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(Effect.orDie)
  yield* git.repo
    .clone({ remote: repository, directory: temp, ...(ref ? { branch: ref } : {}) })
    .pipe(
      Effect.catch(() => {
        if (!ref) return Effect.fail(new Error(`Failed to clone ${repository}`))
        return fs
          .remove(temp, { recursive: true, force: true })
          .pipe(
            Effect.ignore,
            Effect.andThen(git.repo.clone({ remote: repository, directory: temp })),
            Effect.flatMap((repo) => git.sync.resetHard(repo, ref)),
          )
      }),
      Effect.andThen(fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore)),
      Effect.andThen(fs.rename(temp, target)),
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: repository,
            message: `Failed to clone git marketplace source ${repository}`,
            cause,
          }),
      ),
      Effect.ensuring(fs.remove(temp, { recursive: true, force: true }).pipe(Effect.ignore)),
    )
  return target
})

function parseIndexText(text: string, source: string) {
  return Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) =>
      new MarketplaceInstaller.SourceError({
        source,
        message: `Invalid JSON in marketplace index from ${source}`,
        cause,
      }),
  }).pipe(
    Effect.flatMap((parsed) =>
      decodeIndex(parsed).pipe(
        Effect.mapError(
          (cause) =>
            new MarketplaceInstaller.SourceError({
              source,
              message: `Invalid marketplace index schema from ${source}`,
              cause,
            }),
        ),
      ),
    ),
  )
}

export const loadIndex = Effect.fn("MarketplaceSources.loadIndex")(function* (source: Source, refresh = false) {
  const fs = yield* FSUtil.Service
  const http = yield* HttpClient.HttpClient
  if (source.type === "bundled") return bundledIndex
  if (source.type === "local") {
    const file = (yield* fs.isDir(source.path)) ? path.join(source.path, "index.json") : source.path
    const text = yield* fs.readFileString(file).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: file,
            message: `Failed to read marketplace index ${file}`,
            cause,
          }),
      ),
    )
    return yield* parseIndexText(text, file)
  }
  if (source.type === "git") {
    const dir = yield* ensureGitCache(source.repository, source.ref, refresh)
    const file = path.join(dir, "index.json")
    const text = yield* fs.readFileString(file).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: file,
            message: `Failed to read marketplace index ${file}`,
            cause,
          }),
      ),
    )
    return yield* parseIndexText(text, file)
  }
  const url = source.url.endsWith(".json") ? source.url : new URL("index.json", source.url.endsWith("/") ? source.url : `${source.url}/`).href
  const text = yield* HttpClientRequest.get(url).pipe(
    HttpClientRequest.acceptJson,
    http.pipe(HttpClient.filterStatusOk).execute,
    Effect.flatMap((response) => response.text),
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.SourceError({
          source: url,
          message: `Failed to fetch marketplace index ${url}`,
          cause,
        }),
    ),
  )
  return yield* parseIndexText(text, url)
})
