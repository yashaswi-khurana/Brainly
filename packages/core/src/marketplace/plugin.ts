export * as MarketplacePlugin from "./plugin.js"

import path from "path"
import fsPromises from "node:fs/promises"
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser"
import { Host } from "@opencode/plugin/host"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Marketplace } from "@opencode/schema/marketplace"
import { Effect } from "effect"
import { Config } from "../config.js"
import { ConfigDiscovery } from "../config/discovery.js"
import { Location } from "../location.js"
import { ManagedPolicy } from "../managed-policy.js"
import { AbsolutePath } from "../schema.js"
import { SkillDiscovery } from "../skill/discovery.js"
import { MarketplaceInstaller } from "./installer.js"

const versionFile = ".opencode-version"

function packageTarget(spec: string): string {
  const at = spec.lastIndexOf("@")
  if (at <= 0) return spec
  return spec.slice(0, at)
}

function entrySpec(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry
  if (typeof entry === "object" && entry !== null && "package" in entry && typeof entry.package === "string") {
    return entry.package
  }
  return undefined
}

const resolveOverlayRoot = Effect.fn("MarketplacePlugin.resolveOverlayRoot")(function* (
  id: Marketplace.ID,
  scope: Marketplace.InstallScope,
) {
  if (!SkillDiscovery.isSafeSegment(id)) {
    return yield* new MarketplaceInstaller.InvalidItemError({ id, reason: "unsafe plugin id" })
  }
  if (scope === "global") {
    const global = yield* Global.Service
    return AbsolutePath.make(global.config)
  }
  const overlay = yield* ConfigDiscovery.overlay()
  if (!overlay) {
    return yield* new MarketplaceInstaller.InvalidItemError({
      id,
      reason: "project overlay directory is unavailable for the global project",
    })
  }
  return overlay.path
})

const assertAllowedByPolicy = Effect.fn("MarketplacePlugin.assertAllowedByPolicy")(function* (
  id: Marketplace.ID,
  resource: string,
) {
  const config = yield* Config.Service
  const policies = ManagedPolicy.statements(yield* config.entries())
  const matched = ManagedPolicy.match(policies, "plugin.use", resource)
  if (matched?.effect !== "deny") return
  return yield* new MarketplaceInstaller.PolicyDeniedError({
    id,
    action: "plugin.use",
    reason: matched.message,
  })
})

function resolveLocalDirectory(sourcePath: string, location: Location.Interface, global: Global.Interface): string {
  const expanded = sourcePath.startsWith("~/") ? path.join(global.home, sourcePath.slice(2)) : sourcePath
  return path.isAbsolute(expanded) ? expanded : path.resolve(location.directory, expanded)
}

function validateEntrypoints(id: string, target: Host.Target) {
  const entrypoints = Host.resolve(target)
  if (!entrypoints.server && !entrypoints.gui && !entrypoints.tui) {
    return Effect.fail(
      new MarketplaceInstaller.InvalidItemError({
        id,
        reason: "plugin package has no server, GUI, or TUI entrypoint",
      }),
    )
  }
  return Effect.succeed(entrypoints)
}

function readPlugins(text: string, file: string) {
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return Effect.fail(new MarketplaceInstaller.SourceError({ source: file, message: `Invalid JSON in ${file}` }))
  }
  const rawPlugins = (parsed as Record<string, unknown>).plugins
  if (rawPlugins !== undefined && !Array.isArray(rawPlugins)) {
    return Effect.fail(
      new MarketplaceInstaller.SourceError({ source: file, message: `Invalid plugins array in ${file}` }),
    )
  }
  return Effect.succeed((rawPlugins ?? []) as unknown[])
}

const writeConfig = Effect.fn("MarketplacePlugin.writeConfig")(function* (file: AbsolutePath, nextText: string) {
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

const installNpm = Effect.fn("MarketplacePlugin.installNpm")(function* (
  input: MarketplaceInstaller.InstallInput,
  spec: string,
  configPath: AbsolutePath,
) {
  const fs = yield* FSUtil.Service
  const npm = yield* Npm.Service
  yield* assertAllowedByPolicy(input.item.id, packageTarget(spec))

  const installable = yield* Effect.promise(() => Npm.isInstallablePackage(spec))
  if (!installable) {
    return yield* new MarketplaceInstaller.InvalidItemError({
      id: input.item.id,
      reason: `invalid npm package specifier: ${spec}`,
    })
  }

  const installed = yield* npm.add(spec).pipe(
    Effect.mapError(
      (cause) =>
        new MarketplaceInstaller.SourceError({
          source: spec,
          message: `Failed to install npm plugin ${spec}`,
          cause,
        }),
    ),
  )
  yield* validateEntrypoints(input.item.id, installed)

  const exists = yield* fs.exists(configPath).pipe(Effect.orDie)
  const text = exists
    ? yield* fs.readFileString(configPath).pipe(
        Effect.mapError(
          (cause) =>
            new MarketplaceInstaller.SourceError({
              source: configPath,
              message: `Failed to read config file ${configPath}`,
              cause,
            }),
        ),
      )
    : "{}\n"
  const plugins = yield* readPlugins(text, configPath)
  const pkgName = packageTarget(spec)
  const exactMatch = plugins.some((entry) => entrySpec(entry) === spec)
  if (exactMatch) return

  const conflictIndex = plugins.findIndex((entry) => {
    const existing = entrySpec(entry)
    return existing !== undefined && packageTarget(existing) === pkgName
  })
  if (conflictIndex !== -1 && !input.update) {
    const existing = entrySpec(plugins[conflictIndex]) ?? "unknown"
    return yield* new MarketplaceInstaller.InstallConflictError({
      id: input.item.id,
      installedVersion: existing,
      requestedVersion: spec,
    })
  }

  const nextPlugins =
    conflictIndex === -1
      ? [...plugins, spec]
      : plugins.map((entry, idx) => (idx === conflictIndex ? spec : entry))

  const edits = modify(text, ["plugins"], nextPlugins, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  })
  const updated = applyEdits(text, edits)
  yield* writeConfig(configPath, updated.endsWith("\n") ? updated : `${updated}\n`)
})

const installLocal = Effect.fn("MarketplacePlugin.installLocal")(function* (
  input: MarketplaceInstaller.InstallInput,
  sourcePath: string,
  targetDir: AbsolutePath,
) {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  yield* assertAllowedByPolicy(input.item.id, input.item.id)

  const sourceDir = resolveLocalDirectory(sourcePath, location, global)
  if (!(yield* fs.isDir(sourceDir))) {
    return yield* new MarketplaceInstaller.SourceError({
      source: sourceDir,
      message: `Local plugin directory not found: ${sourceDir}`,
    })
  }
  yield* validateEntrypoints(input.item.id, { directory: sourceDir })

  const existingVersion = yield* fs
    .readFileStringSafe(path.join(targetDir, versionFile))
    .pipe(Effect.orElseSucceed(() => undefined))
  if (existingVersion !== undefined && existingVersion !== input.item.version && !input.update) {
    return yield* new MarketplaceInstaller.InstallConflictError({
      id: input.item.id,
      installedVersion: existingVersion,
      requestedVersion: input.item.version,
    })
  }

  const token = crypto.randomUUID()
  const staging = `${targetDir}.tmp-${token}`
  const backup = `${targetDir}.old-${token}`
  yield* fs.makeDirectory(path.dirname(targetDir), { recursive: true }).pipe(Effect.orDie)

  yield* Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: () => fsPromises.cp(sourceDir, staging, { recursive: true }),
      catch: (cause) =>
        new MarketplaceInstaller.SourceError({
          source: sourceDir,
          message: `Failed to copy local plugin from ${sourceDir}`,
          cause,
        }),
    })
    yield* fs.writeWithDirs(path.join(staging, versionFile), input.item.version)
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const exists = yield* fs.exists(targetDir).pipe(Effect.orDie)
        if (exists) yield* fs.rename(targetDir, backup)
        yield* fs.rename(staging, targetDir).pipe(
          Effect.catch((cause) =>
            Effect.gen(function* () {
              if (exists) yield* fs.rename(backup, targetDir).pipe(Effect.ignore)
              return yield* Effect.fail(cause)
            }),
          ),
        )
        if (exists) yield* fs.remove(backup, { recursive: true, force: true }).pipe(Effect.ignore)
      }),
    )
  }).pipe(
    Effect.mapError((cause) =>
      cause instanceof MarketplaceInstaller.SourceError
        ? cause
        : new MarketplaceInstaller.SourceError({
            source: targetDir,
            message: `Failed to install local plugin ${input.item.id} into ${targetDir}`,
            cause,
          }),
    ),
    Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
  )
})

function summarizeEntrypoints(entrypoints: Host.Entrypoints) {
  const active = [
    ...(entrypoints.server ? ["server"] : []),
    ...(entrypoints.gui ? ["gui"] : []),
    ...(entrypoints.tui ? ["tui"] : []),
  ]
  const loopNote = entrypoints.server
    ? "Runs inside the OpenCode server tool loop."
    : "Runs in client UI without server tool-loop execution."
  return {
    entrypoints: {
      ...(entrypoints.server ? { server: entrypoints.server } : {}),
      ...(entrypoints.gui ? { gui: entrypoints.gui } : {}),
      ...(entrypoints.tui ? { tui: entrypoints.tui } : {}),
    },
    riskSummary: `Exposes ${active.join(", ")} entrypoint(s). ${loopNote}`,
  }
}

export const installer: MarketplaceInstaller.Installer = {
  install: Effect.fn("MarketplacePlugin.install")(function* (input) {
    const overlayRoot = yield* resolveOverlayRoot(input.item.id, input.scope)
    if (input.item.source.type === "npm") {
      const configPath = AbsolutePath.make(path.join(overlayRoot, "opencode.json"))
      return yield* installNpm(input, input.item.source.package, configPath)
    }
    if (input.item.source.type === "local") {
      const targetDir = AbsolutePath.make(path.join(overlayRoot, "plugin", input.item.id))
      return yield* installLocal(input, input.item.source.path, targetDir)
    }
    return yield* new MarketplaceInstaller.SourceError({
      source: input.item.id,
      message: `Unsupported source type "${input.item.source.type}" for plugin items`,
    })
  }),

  remove: Effect.fn("MarketplacePlugin.remove")(function* (input) {
    const fs = yield* FSUtil.Service
    const overlayRoot = yield* resolveOverlayRoot(input.id, input.scope)
    const source = input.install?.source
    if (!source || source.type === "local") {
      const targetDir = AbsolutePath.make(path.join(overlayRoot, "plugin", input.id))
      yield* fs.remove(targetDir, { recursive: true, force: true }).pipe(Effect.ignore)
    }
    if (!source || source.type === "npm") {
      const configPath = AbsolutePath.make(path.join(overlayRoot, "opencode.json"))
      if (!(yield* fs.exists(configPath).pipe(Effect.orDie))) return
      const text = yield* fs.readFileString(configPath).pipe(
        Effect.mapError(
          (cause) =>
            new MarketplaceInstaller.SourceError({
              source: configPath,
              message: `Failed to read config file ${configPath}`,
              cause,
            }),
        ),
      )
      const plugins = yield* readPlugins(text, configPath)
      const spec = source?.type === "npm" ? source.package : undefined
      const nextPlugins = plugins.filter((entry) => {
        const current = entrySpec(entry)
        if (!current) return true
        if (spec) return current !== spec && packageTarget(current) !== packageTarget(spec)
        return packageTarget(current) !== input.id
      })
      if (nextPlugins.length === plugins.length) return
      const edits = modify(text, ["plugins"], nextPlugins, {
        formattingOptions: { tabSize: 2, insertSpaces: true },
      })
      yield* writeConfig(configPath, applyEdits(text, edits))
    }
  }),

  preview: Effect.fn("MarketplacePlugin.preview")(function* (item, scope = "project") {
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const npm = yield* Npm.Service
    const overlayRoot = yield* resolveOverlayRoot(item.id, scope)

    if (item.source.type === "npm") {
      const spec = item.source.package
      const resolved = yield* npm.resolve(spec)
      const target = (yield* fs.isDir(resolved.directory))
        ? resolved
        : yield* npm.add(spec).pipe(
            Effect.mapError(
              (cause) =>
                new MarketplaceInstaller.SourceError({
                  source: spec,
                  message: `Failed to resolve npm plugin ${spec}`,
                  cause,
                }),
            ),
          )
      const entrypoints = yield* validateEntrypoints(item.id, target)
      const summary = summarizeEntrypoints(entrypoints)
      return {
        id: item.id,
        type: item.type,
        name: item.name,
        description: item.description,
        target: AbsolutePath.make(path.join(overlayRoot, "opencode.json")),
        spec,
        version: target.version ?? item.version,
        permissions: item.permissions,
        ...summary,
      }
    }

    if (item.source.type === "local") {
      const sourceDir = resolveLocalDirectory(item.source.path, location, global)
      if (!(yield* fs.isDir(sourceDir))) {
        return yield* new MarketplaceInstaller.SourceError({
          source: sourceDir,
          message: `Local plugin directory not found: ${sourceDir}`,
        })
      }
      const entrypoints = yield* validateEntrypoints(item.id, { directory: sourceDir })
      const summary = summarizeEntrypoints(entrypoints)
      return {
        id: item.id,
        type: item.type,
        name: item.name,
        description: item.description,
        target: AbsolutePath.make(path.join(overlayRoot, "plugin", item.id)),
        spec: sourceDir,
        version: item.version,
        permissions: item.permissions,
        ...summary,
      }
    }

    return yield* new MarketplaceInstaller.SourceError({
      source: item.id,
      message: `Unsupported source type "${item.source.type}" for plugin items`,
    })
  }),
}
