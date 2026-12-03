import path from "path"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Document, Info } from "@opencode/schema/config"
import { Marketplace as MarketplaceSchema } from "@opencode/schema/marketplace"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Git } from "@opencode/core/git"
import { Location } from "@opencode/core/location"
import { Marketplace } from "@opencode/core/marketplace"
import { MarketplaceIntegrity } from "@opencode/core/marketplace/integrity"
import { PluginSourceDirectory } from "@opencode/core/plugin/source-directory"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Exit, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const decodeInfo = Schema.decodeUnknownSync(Info)
const decodeItem = Schema.decodeUnknownSync(MarketplaceSchema.Item)

const it = testEffect(Layer.empty)

function makeFakeNpm(
  packages: Record<string, { directory: string; name?: string; version?: string }>,
  onAdd?: (pkg: string) => void,
) {
  return Layer.succeed(
    Npm.Service,
    Npm.Service.of({
      add: (pkg) =>
        Effect.sync(() => {
          onAdd?.(pkg)
          const found = packages[pkg]
          return { directory: found?.directory ?? "/nonexistent", name: found?.name ?? pkg, version: found?.version }
        }),
      resolve: (pkg) =>
        Effect.sync(() => {
          const found = packages[pkg]
          return { directory: found?.directory ?? "/nonexistent", name: found?.name ?? pkg, version: found?.version }
        }),
      check: () => Effect.succeed(true),
      update: (pkg) =>
        Effect.sync(() => ({ directory: packages[pkg]?.directory ?? "/nonexistent", name: pkg })),
      follows: () => Effect.succeed(false),
      reject: () => Effect.succeed(false),
      which: () => Effect.succeed(undefined),
    }),
  )
}

function makeEnv(
  root: string,
  options?: {
    readonly npmLayer?: Layer.Layer<Npm.Service>
    readonly policies?: Array<{ action: "plugin.use"; resource: string; effect: "allow" | "deny" }>
  },
) {
  const projectDir = path.join(root, "project")
  const projectID = Project.ID.make("proj-plugin")
  const loc: Location.Interface = {
    ...location(Location.Ref.make({ directory: AbsolutePath.make(projectDir) })),
    project: {
      id: projectID,
      directory: AbsolutePath.make(projectDir),
      canonical: AbsolutePath.make(projectDir),
    },
  }
  const configEntry = new Document({
    type: "document",
    info: decodeInfo({
      experimental: { marketplace: true, project_overlay: true },
      ...(options?.policies ? { policies: options.policies } : {}),
    }),
  })
  const base = Layer.mergeAll(
    Layer.succeed(
      Global.Service,
      Global.make({
        home: path.join(root, "home"),
        config: path.join(root, "global"),
        cache: path.join(root, "cache"),
        data: path.join(root, "data"),
        state: path.join(root, "state"),
        log: path.join(root, "log"),
      }),
    ),
    Layer.succeed(Location.Service, Location.Service.of(loc)),
    Config.testLayer([configEntry]),
    Flag.testLayer([configEntry]),
    options?.npmLayer ?? makeFakeNpm({}),
    AppNodeBuilder.build(LayerNode.group([FSUtil.node, Git.node, httpClient])),
  )
  return Marketplace.layer.pipe(Layer.provideMerge(base))
}

describe("Marketplace plugin installer", () => {
  it.live("installs npm plugin into project overlay config, validates entrypoints, handles conflicts and remove", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const pkgDir = path.join(tmp.path, "npm-plugin")
          const emptyPkgDir = path.join(tmp.path, "empty-plugin")
          const overlayConfig = path.join(tmp.path, "global", "project", "proj-plugin", "opencode.json")
          const globalConfig = path.join(tmp.path, "global", "opencode.json")

          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "project"), { recursive: true })
            await fs.mkdir(emptyPkgDir, { recursive: true })
            await Bun.write(path.join(emptyPkgDir, "package.json"), JSON.stringify({ name: "@example/empty" }))
            await Bun.write(
              path.join(pkgDir, "package.json"),
              JSON.stringify({ name: "@example/plug", version: "1.0.0", exports: { "./server": "./server.js" } }),
            )
            await Bun.write(path.join(pkgDir, "server.js"), "export default { id: 'plug', effect: () => {} }\n")
            await Bun.write(overlayConfig, JSON.stringify({ plugins: ["other-plugin@1.0.0"] }, null, 2) + "\n")
          })

          const addCalls: string[] = []
          const npmLayer = makeFakeNpm(
            {
              "@example/plug@1.0.0": { directory: pkgDir, name: "@example/plug", version: "1.0.0" },
              "@example/plug@2.0.0": { directory: pkgDir, name: "@example/plug", version: "2.0.0" },
              "@example/empty@1.0.0": { directory: emptyPkgDir, name: "@example/empty", version: "1.0.0" },
            },
            (pkg) => addCalls.push(pkg),
          )

          const itemV1 = decodeItem({
            id: "example-plug",
            type: "plugin",
            name: "Example Plug",
            description: "Test plugin",
            version: "1.0.0",
            source: { type: "npm", package: "@example/plug@1.0.0" },
            integrity: MarketplaceIntegrity.digest("v1"),
          })
          const itemV2 = decodeItem({
            id: "example-plug",
            type: "plugin",
            name: "Example Plug",
            description: "Test plugin v2",
            version: "2.0.0",
            source: { type: "npm", package: "@example/plug@2.0.0" },
            integrity: MarketplaceIntegrity.digest("v2"),
          })
          const emptyItem = decodeItem({
            id: "empty-plug",
            type: "plugin",
            name: "Empty Plug",
            description: "No entrypoint",
            version: "1.0.0",
            source: { type: "npm", package: "@example/empty@1.0.0" },
            integrity: MarketplaceIntegrity.digest("empty"),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service

            // Preview returns spec, version, entrypoints, and risk summary.
            const preview = yield* market.preview(itemV1, "project")
            expect(preview.spec).toBe("@example/plug@1.0.0")
            expect(preview.version).toBe("1.0.0")
            expect(preview.entrypoints?.server).toContain("server.js")
            expect(preview.riskSummary).toContain("server")

            // Package with no entrypoint is refused.
            const noEntryPreview = yield* Effect.exit(market.preview(emptyItem, "project"))
            expect(Exit.isFailure(noEntryPreview)).toBe(true)
            const noEntryInstall = yield* Effect.exit(market.install(emptyItem, { scope: "project" }))
            expect(Exit.isFailure(noEntryInstall)).toBe(true)

            // Install writes to project overlay opencode.json, leaving global config untouched.
            yield* market.install(itemV1, { scope: "project" })
            expect(addCalls).toContain("@example/plug@1.0.0")
            expect(yield* Effect.promise(() => Bun.file(globalConfig).exists())).toBe(false)
            const afterInstall = JSON.parse(yield* Effect.promise(() => Bun.file(overlayConfig).text())) as {
              plugins: string[]
            }
            expect(afterInstall.plugins).toEqual(["other-plugin@1.0.0", "@example/plug@1.0.0"])

            // Idempotent for identical spec.
            yield* market.install(itemV1, { scope: "project" })

            // Different version conflicts without update.
            const conflict = yield* Effect.exit(market.install(itemV2, { scope: "project" }))
            expect(Exit.isFailure(conflict)).toBe(true)

            // Explicit update replaces the spec.
            yield* market.install(itemV2, { scope: "project", update: true })
            const afterUpdate = JSON.parse(yield* Effect.promise(() => Bun.file(overlayConfig).text())) as {
              plugins: string[]
            }
            expect(afterUpdate.plugins).toEqual(["other-plugin@1.0.0", "@example/plug@2.0.0"])

            // Remove deletes only this plugin entry.
            yield* market.remove(itemV2.id, "project")
            const afterRemove = JSON.parse(yield* Effect.promise(() => Bun.file(overlayConfig).text())) as {
              plugins: string[]
            }
            expect(afterRemove.plugins).toEqual(["other-plugin@1.0.0"])
          }).pipe(Effect.provide(makeEnv(tmp.path, { npmLayer })))
        }),
      ),
    ),
  )

  it.live("copies local fixture plugin into overlay plugin/<id>/ for directory discovery and removes it cleanly", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const localSrc = path.join(tmp.path, "local-plugin")
          const overlayRoot = path.join(tmp.path, "global", "project", "proj-plugin")
          const overlayConfig = path.join(overlayRoot, "opencode.json")

          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "project"), { recursive: true })
            await Bun.write(path.join(localSrc, "index.js"), "export default { id: 'local-plug', effect: () => {} }\n")
          })

          const localItem = decodeItem({
            id: "local-plug",
            type: "plugin",
            name: "Local Plug",
            description: "Local fixture plugin",
            version: "1.0.0",
            source: { type: "local", path: localSrc },
            integrity: MarketplaceIntegrity.digest("local"),
          })

          return yield* Effect.gen(function* () {
            const fsUtil = yield* FSUtil.Service
            const market = yield* Marketplace.Service

            const preview = yield* market.preview(localItem, "project")
            expect(preview.entrypoints?.server).toContain("index.js")
            expect(preview.target).toBe(AbsolutePath.make(path.join(overlayRoot, "plugin", "local-plug")))

            yield* market.install(localItem, { scope: "project" })
            // No config entry written for local plugin.
            expect(yield* Effect.promise(() => Bun.file(overlayConfig).exists())).toBe(false)

            // Existing directory source discovers it.
            const discovered = yield* PluginSourceDirectory.discover(fsUtil, overlayRoot)
            expect(discovered).toContain(path.join(overlayRoot, "plugin", "local-plug"))

            // Removing deletes copied directory.
            yield* market.remove(localItem.id, "project")
            expect(yield* PluginSourceDirectory.discover(fsUtil, overlayRoot)).toEqual([])
          }).pipe(Effect.provide(makeEnv(tmp.path)))
        }),
      ),
    ),
  )

  it.live("respects ManagedPolicy plugin.use denial before any npm call", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const addCalls: string[] = []
          const npmLayer = makeFakeNpm({}, (pkg) => addCalls.push(pkg))
          const item = decodeItem({
            id: "denied-plug",
            type: "plugin",
            name: "Denied Plug",
            description: "Blocked",
            version: "1.0.0",
            source: { type: "npm", package: "@evil/blocked-plugin@1.0.0" },
            integrity: MarketplaceIntegrity.digest("x"),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const exit = yield* Effect.exit(market.install(item, { scope: "project" }))
            expect(Exit.isFailure(exit)).toBe(true)
            expect(addCalls).toEqual([])
            expect(yield* market.list()).toEqual([])
          }).pipe(
            Effect.provide(
              makeEnv(tmp.path, {
                npmLayer,
                policies: [{ action: "plugin.use", resource: "@evil/*", effect: "deny" }],
              }),
            ),
          )
        }),
      ),
    ),
  )
})
