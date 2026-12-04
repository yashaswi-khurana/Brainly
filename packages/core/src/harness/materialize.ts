export * as HarnessMaterialize from "./materialize.js"

import fsPromises from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { Project } from "../project.js"
import { AbsolutePath } from "../schema.js"
import { HarnessStore } from "./store.js"

const mappings = [
  { source: "skills", target: "skills" },
  { source: "sub_agents", target: "agent" },
  { source: "scripts", target: "scripts" },
  { source: "plugin", target: "plugin" },
] as const

const Manifest = Schema.Struct({
  revisionID: Schema.optional(Schema.String),
  files: Schema.Array(Schema.String),
})

const decodeManifest = Schema.decodeUnknownSync(Manifest)
const encodeManifest = Schema.encodeSync(Manifest)

export interface Result {
  readonly activeRevisionID: string | undefined
  readonly written: number
  readonly removed: number
}

export interface MaterializeOptions {
  readonly revisionID?: string
  readonly overlayDir?: AbsolutePath
}

export interface Interface {
  readonly materialize: (options?: MaterializeOptions) => Effect.Effect<Result>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessMaterialize") {}

async function readManifest(manifestPath: string) {
  try {
    const raw = await fsPromises.readFile(manifestPath, "utf8")
    return decodeManifest(JSON.parse(raw))
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { files: [] as readonly string[] }
    }
    throw error
  }
}

async function collectFiles(rootDir: string, targetPrefix: string, out: Map<string, Uint8Array>) {
  let entries: import("node:fs").Dirent[]
  try {
    entries = await fsPromises.readdir(rootDir, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
    throw error
  }
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name)
    const relPath = path.posix.join(targetPrefix, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(fullPath, relPath, out)
      continue
    }
    if (!entry.isFile()) continue
    out.set(relPath, await fsPromises.readFile(fullPath))
  }
}

async function pruneEmptyParents(filePath: string, stopDir: string) {
  let current = path.dirname(filePath)
  const resolvedStop = path.resolve(stopDir)
  while (path.resolve(current).startsWith(resolvedStop + path.sep)) {
    const entries = await fsPromises.readdir(current).catch(() => undefined)
    if (!entries || entries.length > 0) break
    await fsPromises.rmdir(current).catch(() => undefined)
    current = path.dirname(current)
  }
}

async function bytesEqual(filePath: string, next: Uint8Array) {
  try {
    const existing = await fsPromises.readFile(filePath)
    return Buffer.compare(existing, next) === 0
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const store = yield* HarnessStore.Service
    const manifestPath = path.join(store.root, "materialized.json")

    const materialize = Effect.fn("HarnessMaterialize.materialize")(function* (options?: MaterializeOptions) {
      if (!(yield* flags.enabled("harness"))) {
        return { activeRevisionID: undefined, written: 0, removed: 0 }
      }
      if (!options?.overlayDir && location.project.id === Project.ID.global) {
        return { activeRevisionID: undefined, written: 0, removed: 0 }
      }
      const overlayDir =
        options?.overlayDir ?? AbsolutePath.make(path.join(global.config, "project", location.project.id))
      const targetRevision =
        options?.revisionID !== undefined ? yield* store.get(options.revisionID) : yield* store.active()
      const trackOwned = options?.overlayDir === undefined

      return yield* Effect.promise(async () => {
        const desired = new Map<string, Uint8Array>()
        if (targetRevision) {
          const revDir = store.revisionDir(targetRevision.id)
          for (const mapping of mappings) {
            await collectFiles(path.join(revDir, mapping.source), mapping.target, desired)
          }
        }

        const previous = trackOwned ? await readManifest(manifestPath) : { files: [] as readonly string[] }
        let removed = 0
        for (const rel of previous.files) {
          if (desired.has(rel)) continue
          const targetFile = path.join(overlayDir, rel)
          try {
            await fsPromises.rm(targetFile, { force: true })
            removed += 1
            const topTarget = rel.split("/")[0]
            if (topTarget) await pruneEmptyParents(targetFile, path.join(overlayDir, topTarget))
          } catch (error) {
            if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error
          }
        }

        let written = 0
        for (const [rel, bytes] of desired) {
          const targetFile = path.join(overlayDir, rel)
          if (await bytesEqual(targetFile, bytes)) continue
          await HarnessStore.writeAtomic(targetFile, bytes)
          written += 1
        }

        if (trackOwned) {
          const nextFiles = [...desired.keys()].toSorted()
          if (nextFiles.length === 0 && !targetRevision) {
            await fsPromises.rm(manifestPath, { force: true })
          } else {
            await HarnessStore.writeAtomic(
              manifestPath,
              JSON.stringify(
                encodeManifest({
                  ...(targetRevision ? { revisionID: targetRevision.id } : {}),
                  files: nextFiles,
                }),
                null,
                2,
              ) + "\n",
            )
          }
        }

        return { activeRevisionID: targetRevision?.id, written, removed }
      })
    })

    return Service.of({ materialize })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, Global.node, HarnessStore.node, Location.node],
})
