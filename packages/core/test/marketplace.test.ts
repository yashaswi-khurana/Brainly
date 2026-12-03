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
import { MarketplaceInstaller } from "@opencode/core/marketplace/installer"
import { MarketplaceIntegrity } from "@opencode/core/marketplace/integrity"
import { MarketplaceLock } from "@opencode/core/marketplace/lock"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { FSUtil } from "@opencode/util/fs-util"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const decodeInfo = Schema.decodeUnknownSync(Info)
const decodeItem = Schema.decodeUnknownSync(MarketplaceSchema.Item)

const it = testEffect(Layer.empty)

function makeEnv(
  root: string,
  options?: {
    readonly sources?: string[]
    readonly registry?: MarketplaceInstaller.InstallerMap
    readonly marketplaceFlag?: boolean
  },
) {
  const globalDir = path.join(root, "global")
  const projectDir = path.join(root, "project")
  const configEntry = new Document({
    type: "document",
    info: decodeInfo({
      ...(options?.sources ? { marketplace: { sources: options.sources } } : {}),
      experimental: options?.marketplaceFlag === false ? { marketplace: false } : { marketplace: true },
    }),
  })
  const base = Layer.mergeAll(
    Layer.succeed(
      Global.Service,
      Global.make({
        home: path.join(root, "home"),
        config: globalDir,
        cache: path.join(root, "cache"),
        data: path.join(root, "data"),
        state: path.join(root, "state"),
        log: path.join(root, "log"),
      }),
    ),
    Layer.succeed(
      Location.Service,
      Location.Service.of(location(Location.Ref.make({ directory: AbsolutePath.make(projectDir) }))),
    ),
    Config.testLayer([configEntry]),
    Flag.testLayer([configEntry]),
    AppNodeBuilder.build(LayerNode.group([FSUtil.node, Git.node, Npm.node, httpClient])),
  )
  return Marketplace.makeLayer(options?.registry).pipe(Layer.provideMerge(base))
}

describe("Marketplace service", () => {
  it.live("searches and resolves across bundled and local sources with newest version", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const sourceDir = path.join(tmp.path, "source")
          const projectDir = path.join(tmp.path, "project")
          yield* Effect.promise(() => fs.mkdir(sourceDir, { recursive: true }))
          yield* Effect.promise(() => fs.mkdir(projectDir, { recursive: true }))

          const itemV1 = decodeItem({
            id: "alpha-skill",
            type: "skill",
            name: "Alpha",
            description: "First version",
            version: "1.0.0",
            source: { type: "local", path: "./alpha" },
            integrity: MarketplaceIntegrity.digest("v1"),
            files: ["SKILL.md"],
          })
          const itemV2 = decodeItem({
            id: "alpha-skill",
            type: "skill",
            name: "Alpha",
            description: "Second version",
            version: "1.2.0",
            source: { type: "local", path: "./alpha" },
            integrity: MarketplaceIntegrity.digest("v2"),
            files: ["SKILL.md"],
            tags: ["productivity"],
          })
          const mcpItem = decodeItem({
            id: "beta-mcp",
            type: "mcp",
            name: "Beta MCP",
            description: "Server tool",
            version: "0.1.0",
            source: { type: "npm", package: "@example/beta" },
            integrity: MarketplaceIntegrity.digest("mcp"),
          })
          const indexPath = path.join(sourceDir, "index.json")
          yield* Effect.promise(() =>
            Bun.write(indexPath, JSON.stringify({ schemaVersion: 1, items: [itemV1, itemV2, mcpItem] })),
          )

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const sources = yield* market.sources()
            expect(sources.map((s) => s.type)).toEqual(["bundled", "local"])

            const all = yield* market.search()
            expect(all.map((item) => `${item.id}@${item.version}`)).toEqual(["alpha-skill@1.2.0", "beta-mcp@0.1.0"])

            const filtered = yield* market.search({ query: "productivity", type: "skill" })
            expect(filtered.map((item) => item.id)).toEqual([MarketplaceSchema.ID.make("alpha-skill")])

            const resolvedV1 = yield* market.resolve("alpha-skill", "1.0.0")
            expect(resolvedV1.version).toBe("1.0.0")

            const missing = yield* Effect.exit(market.resolve("nonexistent"))
            expect(Exit.isFailure(missing)).toBe(true)

            // Cached index is not re-read until update() is called.
            yield* Effect.promise(() => Bun.write(indexPath, JSON.stringify({ schemaVersion: 1, items: [mcpItem] })))
            expect((yield* market.search()).length).toBe(2)

            yield* market.update()
            expect((yield* market.search()).map((item) => item.id)).toEqual([MarketplaceSchema.ID.make("beta-mcp")])
          }).pipe(Effect.provide(makeEnv(tmp.path, { sources: [indexPath] })))
        }),
      ),
    ),
  )

  it.live("fails cleanly on unsupported type and writes no lock entry", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const item = decodeItem({
            id: "unregistered-mcp",
            type: "mcp",
            name: "Unregistered",
            description: "No installer",
            version: "1.0.0",
            source: { type: "npm", package: "@example/unregistered" },
            integrity: MarketplaceIntegrity.digest("x"),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const exit = yield* Effect.exit(market.install(item, { scope: "project" }))
            expect(Exit.isFailure(exit)).toBe(true)
            expect(yield* market.list()).toEqual([])
            const exists = yield* Effect.promise(() =>
              Bun.file(path.join(tmp.path, "project", ".opencode", "environment.lock.json")).exists(),
            )
            expect(exists).toBe(false)
          }).pipe(Effect.provide(makeEnv(tmp.path)))
        }),
      ),
    ),
  )

  it.live("installs, previews, lists, and removes with fake installer across both lock scopes", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const events: string[] = []
          const fakeInstaller: MarketplaceInstaller.Installer = {
            install: (input) =>
              Effect.sync(() => {
                events.push(`install:${input.item.id}:${input.scope}`)
              }),
            remove: (input) =>
              Effect.sync(() => {
                events.push(`remove:${input.id}:${input.scope}`)
              }),
            preview: (item) =>
              Effect.succeed({
                id: item.id,
                type: item.type,
                name: item.name,
                description: item.description,
                target: AbsolutePath.make(path.join(tmp.path, "target", item.id)),
                permissions: item.permissions,
              }),
          }

          const itemA = decodeItem({
            id: "tool-a",
            type: "mcp",
            name: "Tool A",
            description: "MCP A",
            version: "1.0.0",
            source: { type: "npm", package: "@example/a" },
            integrity: MarketplaceIntegrity.digest("a"),
            permissions: { commands: ["node"] },
          })
          const itemB = decodeItem({
            id: "tool-b",
            type: "mcp",
            name: "Tool B",
            description: "MCP B",
            version: "2.0.0",
            source: { type: "npm", package: "@example/b" },
            integrity: MarketplaceIntegrity.digest("b"),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const preview = yield* market.preview(itemA)
            expect(preview.permissions?.commands).toEqual(["node"])

            yield* market.install(itemA, { scope: "project" })
            yield* market.install(itemB, { scope: "global" })
            expect(events).toEqual(["install:tool-a:project", "install:tool-b:global"])

            const listed = yield* market.list()
            expect(listed.map((entry) => `${entry.id}:${entry.scope}`)).toEqual(["tool-a:project", "tool-b:global"])

            // Concurrent reads succeed cleanly.
            const reads = yield* Effect.all([market.list(), market.list(), market.list()], { concurrency: "unbounded" })
            expect(reads.every((r) => r.length === 2)).toBe(true)

            const global = yield* Global.Service
            const loc = yield* Location.Service
            expect(MarketplaceLock.lockPath("project", loc, global)).toBe(
              AbsolutePath.make(path.join(tmp.path, "project", ".opencode", "environment.lock.json")),
            )
            expect(MarketplaceLock.lockPath("global", loc, global)).toBe(
              AbsolutePath.make(path.join(tmp.path, "global", "marketplace.lock.json")),
            )

            yield* market.remove(itemA.id, "project")
            expect((yield* market.list()).map((entry) => entry.id)).toEqual([itemB.id])
            expect(events).toContain("remove:tool-a:project")
          }).pipe(Effect.provide(makeEnv(tmp.path, { registry: { mcp: fakeInstaller } })))
        }),
      ),
    ),
  )

  it.live("rejects corrupted integrity digest and respects disabled flag", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const mismatch = yield* Effect.exit(
            MarketplaceIntegrity.verify("corrupted", MarketplaceIntegrity.digest("expected"), "payload"),
          )
          expect(Exit.isFailure(mismatch)).toBe(true)

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const exit = yield* Effect.exit(market.sources())
            expect(Exit.isFailure(exit)).toBe(true)
          }).pipe(Effect.provide(makeEnv(tmp.path, { marketplaceFlag: false })))
        }),
      ),
    ),
  )
})
