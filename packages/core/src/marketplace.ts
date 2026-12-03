export * as Marketplace from "./marketplace.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Marketplace as MarketplaceSchema } from "@opencode/schema/marketplace"
import { Context, Effect, Layer, Ref } from "effect"
import { HttpClient } from "effect/http"
import { Config } from "./config.js"
import { Flag } from "./flag.js"
import { Git } from "./git.js"
import { Location } from "./location.js"
import { MarketplaceInstaller } from "./marketplace/installer.js"
import { MarketplaceInstallers } from "./marketplace/installers.js"
import { MarketplaceLock } from "./marketplace/lock.js"
import { MarketplaceSources } from "./marketplace/sources.js"

export type Error = MarketplaceInstaller.MarketplaceError

export interface SearchInput {
  readonly query?: string
  readonly type?: MarketplaceSchema.ItemType
}

export interface InstallOptions {
  readonly scope: MarketplaceSchema.InstallScope
  readonly update?: boolean
}

export interface Interface {
  readonly sources: () => Effect.Effect<readonly MarketplaceSources.Source[], Error>
  readonly update: () => Effect.Effect<void, Error>
  readonly search: (input?: SearchInput) => Effect.Effect<readonly MarketplaceSchema.Item[], Error>
  readonly resolve: (id: string, version?: string) => Effect.Effect<MarketplaceSchema.Item, Error>
  readonly preview: (
    item: MarketplaceSchema.Item,
    scope?: MarketplaceSchema.InstallScope,
  ) => Effect.Effect<MarketplaceInstaller.Preview, Error>
  readonly install: (item: MarketplaceSchema.Item, options: InstallOptions) => Effect.Effect<MarketplaceSchema.Install, Error>
  readonly remove: (id: MarketplaceSchema.ID, scope: MarketplaceSchema.InstallScope) => Effect.Effect<void, Error>
  readonly list: () => Effect.Effect<readonly MarketplaceSchema.Install[], Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Marketplace") {}

function compareVersions(a: string, b: string): number {
  const partsA = a.replace(/^v/i, "").split(/[.-]/).map((part) => Number(part))
  const partsB = b.replace(/^v/i, "").split(/[.-]/).map((part) => Number(part))
  const length = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < length; i++) {
    const left = partsA[i] ?? 0
    const right = partsB[i] ?? 0
    if (Number.isNaN(left) || Number.isNaN(right)) return a < b ? -1 : a > b ? 1 : 0
    if (left !== right) return left - right
  }
  return a < b ? -1 : a > b ? 1 : 0
}

export const makeLayer = (registry: MarketplaceInstaller.InstallerMap = MarketplaceInstallers.installers) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const config = yield* Config.Service
      const flag = yield* Flag.Service
      const global = yield* Global.Service
      const location = yield* Location.Service
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const npm = yield* Npm.Service
      const http = yield* HttpClient.HttpClient
      const lock = yield* MarketplaceLock.make()
    const cache = yield* Ref.make(new Map<string, MarketplaceSchema.Index>())

    const ensureEnabled = Effect.fn("Marketplace.ensureEnabled")(function* () {
      if (!(yield* flag.enabled("marketplace"))) return yield* new MarketplaceInstaller.DisabledError()
    })

    const provideDeps = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        FSUtil.Service | Global.Service | Location.Service | Config.Service | Git.Service | Npm.Service | HttpClient.HttpClient
      >,
    ): Effect.Effect<A, E> =>
      effect.pipe(
        Effect.provideService(FSUtil.Service, fs),
        Effect.provideService(Global.Service, global),
        Effect.provideService(Location.Service, location),
        Effect.provideService(Config.Service, config),
        Effect.provideService(Git.Service, git),
        Effect.provideService(Npm.Service, npm),
        Effect.provideService(HttpClient.HttpClient, http),
      )

    const currentSources = () =>
      config.entries().pipe(Effect.map((entries) => MarketplaceSources.configuredSources(entries, location, global)))

    const loadAll = Effect.fn("Marketplace.loadAll")(function* (refresh = false) {
      const list = yield* currentSources()
      const currentCache = yield* Ref.get(cache)
      const items: MarketplaceSchema.Item[] = []
      const nextCache = new Map(currentCache)
      for (const source of list) {
        const key = MarketplaceSources.sourceKey(source)
        const cached = refresh ? undefined : nextCache.get(key)
        const index = cached ?? (yield* provideDeps(MarketplaceSources.loadIndex(source, refresh)))
        nextCache.set(key, index)
        items.push(...index.items)
      }
      yield* Ref.set(cache, nextCache)
      return items
    })

    const getInstaller = (type: MarketplaceSchema.ItemType) => {
      const installer = registry[type]
      if (!installer) return Effect.fail(new MarketplaceInstaller.UnsupportedTypeError({ type }))
      return Effect.succeed(installer)
    }

    return Service.of({
      sources: Effect.fn("Marketplace.sources")(function* () {
        yield* ensureEnabled()
        return yield* currentSources()
      }),

      update: Effect.fn("Marketplace.update")(function* () {
        yield* ensureEnabled()
        yield* Ref.set(cache, new Map())
        yield* loadAll(true)
      }),

      search: Effect.fn("Marketplace.search")(function* (input) {
        yield* ensureEnabled()
        const items = yield* loadAll(false)
        const query = input?.query?.trim().toLowerCase()
        const filtered = items.filter((item) => {
          if (input?.type && item.type !== input.type) return false
          if (!query) return true
          return (
            item.id.toLowerCase().includes(query) ||
            item.name.toLowerCase().includes(query) ||
            item.description.toLowerCase().includes(query) ||
            (item.tags?.some((tag) => tag.toLowerCase().includes(query)) ?? false)
          )
        })
        const newest = new Map<MarketplaceSchema.ID, MarketplaceSchema.Item>()
        for (const item of filtered) {
          const existing = newest.get(item.id)
          if (!existing || compareVersions(item.version, existing.version) > 0) newest.set(item.id, item)
        }
        return Array.from(newest.values())
      }),

      resolve: Effect.fn("Marketplace.resolve")(function* (id, version) {
        yield* ensureEnabled()
        const items = yield* loadAll(false)
        const matching = items.filter((item) => item.id === id && (version === undefined || item.version === version))
        if (matching.length === 0) return yield* new MarketplaceInstaller.NotFoundError({ id, version })
        return matching.toSorted((a, b) => compareVersions(b.version, a.version))[0]
      }),

      preview: Effect.fn("Marketplace.preview")(function* (item, scope = "project") {
        yield* ensureEnabled()
        const installer = yield* getInstaller(item.type)
        return yield* provideDeps(installer.preview(item, scope))
      }),

      install: Effect.fn("Marketplace.install")(function* (item, options) {
        yield* ensureEnabled()
        const installer = yield* getInstaller(item.type)
        yield* provideDeps(installer.install({ item, scope: options.scope, update: options.update }))
        const entry: MarketplaceSchema.Install = {
          id: item.id,
          version: item.version,
          type: item.type,
          integrity: item.integrity,
          scope: options.scope,
          installedAt: Date.now(),
          source: item.source,
        }
        yield* lock.upsert(options.scope, entry)
        return entry
      }),

      remove: Effect.fn("Marketplace.remove")(function* (id, scope) {
        yield* ensureEnabled()
        const current = yield* lock.read(scope)
        const existing = current.installs.find((entry) => entry.id === id)
        if (!existing) return
        const installer = yield* getInstaller(existing.type)
        yield* provideDeps(installer.remove({ id, scope, install: existing }))
        yield* lock.remove(scope, id)
      }),

      list: Effect.fn("Marketplace.list")(function* () {
        yield* ensureEnabled()
        return yield* lock.list()
      }),
    })
  }),
)

export const layer = makeLayer()

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Global.node, Location.node, Config.node, Flag.node, Git.node, Npm.node, httpClient],
})
