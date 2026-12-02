export * as MarketplaceLock from "./lock.js"

import path from "path"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Marketplace } from "@opencode/schema/marketplace"
import { Effect, Schema, Semaphore } from "effect"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { MarketplaceInstaller } from "./installer.js"

const emptyLock = (): Marketplace.Lock => ({
  schemaVersion: 1,
  installs: [],
})

const decodeLock = Schema.decodeUnknownEffect(Marketplace.Lock)

function sortInstalls(installs: readonly Marketplace.Install[]): Marketplace.Install[] {
  return installs.toSorted((a, b) => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1
    if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1
    return 0
  })
}

export function lockPath(
  scope: Marketplace.InstallScope,
  location: Location.Interface,
  global: Global.Interface,
): AbsolutePath {
  if (scope === "global") return AbsolutePath.make(path.join(global.config, "marketplace.lock.json"))
  return AbsolutePath.make(path.join(location.directory, ".opencode", "environment.lock.json"))
}

export const make = Effect.fnUntraced(function* () {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const locks = new Map<string, Semaphore.Semaphore>()

  const mutex = (file: string) => {
    const existing = locks.get(file)
    if (existing) return existing
    const created = Semaphore.makeUnsafe(1)
    locks.set(file, created)
    return created
  }

  const read = Effect.fn("MarketplaceLock.read")(function* (scope: Marketplace.InstallScope) {
    const file = lockPath(scope, location, global)
    const exists = yield* fs.exists(file).pipe(Effect.orDie)
    if (!exists) return emptyLock()
    const raw = yield* fs.readFileString(file).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: file,
            message: `Failed to read lock file ${file}`,
            cause,
          }),
      ),
    )
    const parsed = yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: (cause) =>
        new MarketplaceInstaller.SourceError({
          source: file,
          message: `Invalid JSON in lock file ${file}`,
          cause,
        }),
    })
    return yield* decodeLock(parsed).pipe(
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: file,
            message: `Invalid lock schema in ${file}`,
            cause,
          }),
      ),
    )
  })

  const write = Effect.fn("MarketplaceLock.write")(function* (
    scope: Marketplace.InstallScope,
    lock: Marketplace.Lock,
  ) {
    const file = lockPath(scope, location, global)
    const normalized: Marketplace.Lock = {
      schemaVersion: 1,
      installs: sortInstalls(lock.installs),
    }
    const content = `${JSON.stringify(normalized, null, 2)}\n`
    const temp = `${file}.tmp-${crypto.randomUUID()}`
    yield* fs.writeWithDirs(temp, content).pipe(
      Effect.andThen(fs.rename(temp, file)),
      Effect.mapError(
        (cause) =>
          new MarketplaceInstaller.SourceError({
            source: file,
            message: `Failed to write lock file ${file}`,
            cause,
          }),
      ),
      Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)),
    )
  })

  const upsert = (scope: Marketplace.InstallScope, install: Marketplace.Install) =>
    mutex(lockPath(scope, location, global)).withPermit(
      Effect.gen(function* () {
        const current = yield* read(scope)
        const next = current.installs.filter((entry) => entry.id !== install.id)
        next.push(install)
        yield* write(scope, { schemaVersion: 1, installs: next })
      }),
    )

  const remove = (scope: Marketplace.InstallScope, id: Marketplace.ID) =>
    mutex(lockPath(scope, location, global)).withPermit(
      Effect.gen(function* () {
        const current = yield* read(scope)
        const next = current.installs.filter((entry) => entry.id !== id)
        if (next.length === current.installs.length) return
        yield* write(scope, { schemaVersion: 1, installs: next })
      }),
    )

  const list = () =>
    Effect.all([read("project"), read("global")]).pipe(
      Effect.map(([project, globalLock]) => [...project.installs, ...globalLock.installs]),
    )

  return { read, upsert, remove, list }
})
