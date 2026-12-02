export * as MarketplaceSkill from "./skill.js"

import path from "path"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Marketplace } from "@opencode/schema/marketplace"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { ConfigDiscovery } from "../config/discovery.js"
import { ConfigMarkdown } from "../config/markdown.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { SkillDiscovery } from "../skill/discovery.js"
import { MarketplaceInstaller } from "./installer.js"
import { MarketplaceIntegrity } from "./integrity.js"
import { MarketplaceSources } from "./sources.js"

const fileConcurrency = 8
const versionFile = ".opencode-version"

function manifestFile(item: Marketplace.Item): string | undefined {
  if (!item.files) return undefined
  if (item.files.includes("SKILL.md")) return "SKILL.md"
  if (item.files.includes(`${item.id}.md`)) return `${item.id}.md`
  return undefined
}

function validateItem(item: Marketplace.Item) {
  if (!SkillDiscovery.isSafeSegment(item.id)) {
    return Effect.fail(new MarketplaceInstaller.InvalidItemError({ id: item.id, reason: "unsafe skill id" }))
  }
  const files = item.files
  if (!files || !manifestFile(item)) {
    return Effect.fail(
      new MarketplaceInstaller.InvalidItemError({
        id: item.id,
        reason: `skill items must include SKILL.md or ${item.id}.md in files`,
      }),
    )
  }
  const unsafe = files.find((file) => !SkillDiscovery.isSafeRelativePath(file))
  if (unsafe) {
    return Effect.fail(
      new MarketplaceInstaller.InvalidItemError({
        id: item.id,
        reason: `unsafe relative file path: ${unsafe}`,
      }),
    )
  }
  if (item.source.type === "npm") {
    return Effect.fail(
      new MarketplaceInstaller.SourceError({
        source: item.source.package,
        message: "npm sources are not supported for skill items",
      }),
    )
  }
  return Effect.succeed(files)
}

const resolveTarget = Effect.fn("MarketplaceSkill.resolveTarget")(function* (
  id: Marketplace.ID,
  scope: Marketplace.InstallScope,
) {
  if (!SkillDiscovery.isSafeSegment(id)) {
    return yield* new MarketplaceInstaller.InvalidItemError({ id, reason: "unsafe skill id" })
  }
  if (scope === "global") {
    const global = yield* Global.Service
    return AbsolutePath.make(path.join(global.config, "skills", id))
  }
  const overlay = yield* ConfigDiscovery.overlay()
  if (!overlay) {
    return yield* new MarketplaceInstaller.InvalidItemError({
      id,
      reason: "project overlay directory is unavailable for the global project",
    })
  }
  return AbsolutePath.make(path.join(overlay.path, "skills", id))
})

const fetchFile = Effect.fn("MarketplaceSkill.fetchFile")(function* (
  source: Marketplace.Source,
  file: string,
  localRoot?: string,
) {
  const fs = yield* FSUtil.Service
  const http = yield* HttpClient.HttpClient
  if (source.type === "npm") {
    return yield* new MarketplaceInstaller.SourceError({
      source: source.package,
      message: "npm sources are not supported for skill items",
    })
  }
  if (source.type === "http") {
    const base = new URL(source.base.endsWith("/") ? source.base : `${source.base}/`)
    const url = new URL(file, base)
    if (url.origin !== base.origin) {
      return yield* new MarketplaceInstaller.SourceError({
        source: source.base,
        message: `Skill file ${file} resolves outside base origin ${base.origin}`,
      })
    }
    const buffer = yield* HttpClientRequest.get(url.href).pipe(
      http.pipe(HttpClient.filterStatusOk).execute,
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: url.href,
            message: `Failed to fetch skill file ${url.href}`,
            cause,
          }),
      ),
    )
    return new Uint8Array(buffer)
  }
  const root = localRoot!
  const full = path.resolve(root, file)
  if (!FSUtil.contains(root, full) || full === root) {
    return yield* new MarketplaceInstaller.SourceError({
      source: root,
      message: `Skill file ${file} escapes source directory ${root}`,
    })
  }
  return yield* fs.readFile(full).pipe(
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.SourceError({
          source: full,
          message: `Failed to read skill file ${full}`,
          cause,
        }),
    ),
  )
})

const resolveSourceRoot = Effect.fn("MarketplaceSkill.resolveSourceRoot")(function* (source: Marketplace.Source) {
  if (source.type === "http" || source.type === "npm") return undefined
  if (source.type === "git") {
    return yield* MarketplaceSources.ensureGitCache(source.repository, source.ref)
  }
  const global = yield* Global.Service
  const location = yield* Location.Service
  const expanded = source.path.startsWith("~/") ? path.join(global.home, source.path.slice(2)) : source.path
  return path.isAbsolute(expanded) ? expanded : path.resolve(location.directory, expanded)
})

function extractDescription(markdownText: string): string | undefined {
  const parsed = ConfigMarkdown.parseOption(markdownText)
  if (!parsed || typeof parsed.data !== "object" || parsed.data === null || Array.isArray(parsed.data)) return undefined
  const description = (parsed.data as Record<string, unknown>).description
  return typeof description === "string" && description.length > 0 ? description : undefined
}

export const installer: MarketplaceInstaller.Installer = {
  install: Effect.fn("MarketplaceSkill.install")(function* (input) {
    const fs = yield* FSUtil.Service
    const files = yield* validateItem(input.item)
    const target = yield* resolveTarget(input.item.id, input.scope)
    const sourceRoot = yield* resolveSourceRoot(input.item.source)

    const fetched = yield* Effect.forEach(
      files,
      (file) => fetchFile(input.item.source, file, sourceRoot).pipe(Effect.map((bytes) => ({ path: file, bytes }))),
      { concurrency: fileConcurrency },
    )
    yield* MarketplaceIntegrity.verifyFiles(fetched, input.item.integrity, input.item.id)

    const existingVersion = yield* fs
      .readFileStringSafe(path.join(target, versionFile))
      .pipe(Effect.orElseSucceed(() => undefined))
    if (existingVersion !== undefined && existingVersion !== input.item.version && !input.update) {
      return yield* new MarketplaceInstaller.InstallConflictError({
        id: input.item.id,
        installedVersion: existingVersion,
        requestedVersion: input.item.version,
      })
    }

    const token = crypto.randomUUID()
    const staging = `${target}.tmp-${token}`
    const backup = `${target}.old-${token}`
    yield* fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(Effect.orDie)

    yield* Effect.gen(function* () {
      yield* Effect.forEach(
        fetched,
        (entry) => fs.writeWithDirs(path.join(staging, entry.path), entry.bytes),
        { concurrency: fileConcurrency, discard: true },
      )
      yield* fs.writeWithDirs(path.join(staging, versionFile), input.item.version)
      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const exists = yield* fs.exists(target).pipe(Effect.orDie)
          if (exists) yield* fs.rename(target, backup)
          yield* fs.rename(staging, target).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                if (exists) yield* fs.rename(backup, target).pipe(Effect.ignore)
                return yield* Effect.fail(cause)
              }),
            ),
          )
          if (exists) yield* fs.remove(backup, { recursive: true, force: true }).pipe(Effect.ignore)
        }),
      )
    }).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: target,
            message: `Failed to install skill ${input.item.id} into ${target}`,
            cause,
          }),
      ),
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    )
  }),

  remove: Effect.fn("MarketplaceSkill.remove")(function* (input) {
    const fs = yield* FSUtil.Service
    const target = yield* resolveTarget(input.id, input.scope)
    yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore)
  }),

  preview: Effect.fn("MarketplaceSkill.preview")(function* (item, scope = "project") {
    const files = yield* validateItem(item)
    const target = yield* resolveTarget(item.id, scope)
    const manifest = manifestFile(item)
    const frontmatterDescription = manifest
      ? yield* resolveSourceRoot(item.source).pipe(
          Effect.flatMap((sourceRoot) => fetchFile(item.source, manifest, sourceRoot)),
          Effect.map((bytes) => extractDescription(new TextDecoder().decode(bytes))),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined
    return {
      id: item.id,
      type: item.type,
      name: item.name,
      description: frontmatterDescription ?? item.description,
      target,
      files,
      permissions: item.permissions,
    }
  }),
}
