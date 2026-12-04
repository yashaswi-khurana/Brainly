export * as HarnessStore from "./store.js"

import crypto from "node:crypto"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { AbsolutePath, NonNegativeInt } from "../schema.js"

export const textComponents = ["system_prompt", "guardrails", "memory", "tool_guidance"] as const
export type TextComponent = (typeof textComponents)[number]

const IndexFile = Schema.Struct({
  nextSeq: NonNegativeInt,
  revisions: Schema.Array(Harness.Revision),
})
type IndexFile = typeof IndexFile.Type

const ActiveFile = Schema.Struct({
  id: Schema.NonEmptyString,
  updatedAt: NonNegativeInt,
})
type ActiveFile = typeof ActiveFile.Type

const ModeFile = Schema.Struct({
  mode: Harness.Mode,
  updatedAt: NonNegativeInt,
})

const decodeIndex = Schema.decodeUnknownSync(IndexFile)
const encodeIndex = Schema.encodeSync(IndexFile)
const decodeActive = Schema.decodeUnknownSync(ActiveFile)
const encodeActive = Schema.encodeSync(ActiveFile)
const decodeMode = Schema.decodeUnknownSync(ModeFile)
const encodeMode = Schema.encodeSync(ModeFile)
const decodeRevision = Schema.decodeUnknownSync(Harness.Revision)

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessStore.DisabledError", {}) {
  override get message() {
    return "Harness feature flag is disabled"
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("HarnessStore.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `Harness revision not found: ${this.id}`
  }
}

export class UnsafePathError extends Schema.TaggedError<UnsafePathError>()("HarnessStore.UnsafePathError", {
  path: Schema.String,
}) {
  override get message() {
    return `Unsafe harness relative path: ${this.path}`
  }
}

export interface CreateInput {
  readonly parent?: string
  readonly createdAt?: number
  readonly adopted?: boolean
  readonly why?: string
  readonly evidence?: Harness.Evidence
  readonly components?: Harness.ComponentVersions
  readonly text?: Partial<Record<TextComponent, string>>
  readonly files?: Readonly<Record<string, string | Uint8Array>>
}

export interface AdoptInput {
  readonly why: string
  readonly evidence: Harness.Evidence
}

export interface Interface {
  readonly root: AbsolutePath
  readonly revisionDir: (id: string) => AbsolutePath
  readonly list: () => Effect.Effect<ReadonlyArray<Harness.Revision>>
  readonly get: (id: string) => Effect.Effect<Harness.Revision | undefined>
  readonly active: () => Effect.Effect<Harness.Revision | undefined>
  readonly readText: (id: string) => Effect.Effect<Partial<Record<TextComponent, string>>>
  readonly create: (
    input: CreateInput,
  ) => Effect.Effect<Harness.Revision, DisabledError | UnsafePathError>
  readonly activate: (id: string) => Effect.Effect<Harness.Revision, DisabledError | NotFoundError>
  readonly deactivate: () => Effect.Effect<void, DisabledError>
  readonly adopt: (id: string, input: AdoptInput) => Effect.Effect<Harness.Revision, DisabledError | NotFoundError>
  readonly remove: (id: string) => Effect.Effect<void, DisabledError>
  readonly readModeOverride: () => Effect.Effect<Harness.Mode | undefined>
  readonly writeModeOverride: (mode: Harness.Mode) => Effect.Effect<void, DisabledError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessStore") {}

export async function writeAtomic(filePath: string, data: string | Uint8Array) {
  await fsPromises.mkdir(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${crypto.randomUUID()}.tmp`
  await fsPromises.writeFile(tmp, data)
  await fsPromises.rename(tmp, filePath)
}

async function readJsonOptional(filePath: string): Promise<unknown | undefined> {
  try {
    const raw = await fsPromises.readFile(filePath, "utf8")
    return JSON.parse(raw) as unknown
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

function isSafeRelativePath(rel: string) {
  if (!rel || path.isAbsolute(rel)) return false
  const normalized = path.posix.normalize(rel.replaceAll("\\", "/"))
  return normalized !== "." && !normalized.startsWith("../") && normalized !== ".."
}

function formatRevisionID(seq: number) {
  return `rev_${String(seq).padStart(6, "0")}`
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const root = AbsolutePath.make(path.join(global.config, "project", location.project.id, "harness"))
    const indexPath = path.join(root, "index.json")
    const activePath = path.join(root, "active.json")
    const modePath = path.join(root, "mode.json")
    const revisionDir = (id: string) => AbsolutePath.make(path.join(root, "revisions", id))

    const requireEnabled = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("harness"))) return yield* new DisabledError()
    })

    const readIndex = Effect.fnUntraced(function* (): Effect.fn.Return<IndexFile> {
      const raw = yield* Effect.promise(() => readJsonOptional(indexPath))
      if (raw === undefined) return { nextSeq: 1, revisions: [] }
      return decodeIndex(raw)
    })

    const writeIndex = (index: IndexFile) =>
      Effect.promise(() => writeAtomic(indexPath, JSON.stringify(encodeIndex(index), null, 2) + "\n"))

    const list = Effect.fn("HarnessStore.list")(function* () {
      if (!(yield* flags.enabled("harness"))) return []
      return (yield* readIndex()).revisions
    })

    const get = Effect.fn("HarnessStore.get")(function* (id: string) {
      if (!(yield* flags.enabled("harness"))) return undefined
      return (yield* readIndex()).revisions.find((revision) => revision.id === id)
    })

    const active = Effect.fn("HarnessStore.active")(function* () {
      if (!(yield* flags.enabled("harness"))) return undefined
      const raw = yield* Effect.promise(() => readJsonOptional(activePath))
      if (raw === undefined) return undefined
      const pointer = decodeActive(raw)
      return (yield* readIndex()).revisions.find((revision) => revision.id === pointer.id)
    })

    const readText = Effect.fn("HarnessStore.readText")(function* (id: string) {
      if (!(yield* flags.enabled("harness"))) return {}
      const dir = revisionDir(id)
      const entries = yield* Effect.forEach(
        textComponents,
        (component) =>
          Effect.promise(async () => {
            try {
              const content = await fsPromises.readFile(path.join(dir, `${component}.md`), "utf8")
              return [component, content] as const
            } catch (error) {
              if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
              throw error
            }
          }),
        { concurrency: "unbounded" },
      )
      return Object.fromEntries(entries.filter((entry): entry is readonly [TextComponent, string] => entry !== undefined))
    })

    const create = Effect.fn("HarnessStore.create")(function* (input: CreateInput) {
      yield* requireEnabled()
      const fileEntries = Object.entries(input.files ?? {})
      for (const [rel] of fileEntries) {
        if (!isSafeRelativePath(rel)) return yield* new UnsafePathError({ path: rel })
      }
      const index = yield* readIndex()
      const seq = Math.max(1, index.nextSeq)
      const id = formatRevisionID(seq)
      const dir = revisionDir(id)

      const revision = decodeRevision({
        id,
        ...(input.parent !== undefined ? { parent: input.parent } : {}),
        createdAt: input.createdAt ?? Date.now(),
        adopted: input.adopted ?? false,
        ...(input.why !== undefined ? { why: input.why } : {}),
        ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
        components: input.components ?? {},
      })

      yield* Effect.promise(async () => {
        await fsPromises.mkdir(dir, { recursive: true })
        for (const component of textComponents) {
          const text = input.text?.[component]
          if (text !== undefined) {
            await writeAtomic(path.join(dir, `${component}.md`), text)
          }
        }
        for (const [rel, data] of fileEntries) {
          await writeAtomic(path.join(dir, rel), data)
        }
      })

      yield* writeIndex({
        nextSeq: seq + 1,
        revisions: [...index.revisions, revision],
      })
      return revision
    })

    const activate = Effect.fn("HarnessStore.activate")(function* (id: string) {
      yield* requireEnabled()
      const revision = (yield* readIndex()).revisions.find((item) => item.id === id)
      if (!revision) return yield* new NotFoundError({ id })
      yield* Effect.promise(() =>
        writeAtomic(activePath, JSON.stringify(encodeActive({ id, updatedAt: Date.now() }), null, 2) + "\n"),
      )
      return revision
    })

    const deactivate = Effect.fn("HarnessStore.deactivate")(function* () {
      yield* requireEnabled()
      yield* Effect.promise(() => fsPromises.rm(activePath, { force: true }))
    })

    const adopt = Effect.fn("HarnessStore.adopt")(function* (id: string, input: AdoptInput) {
      yield* requireEnabled()
      const index = yield* readIndex()
      const existing = index.revisions.find((item) => item.id === id)
      if (!existing) return yield* new NotFoundError({ id })
      const updated = decodeRevision({
        ...existing,
        adopted: true,
        why: input.why,
        evidence: input.evidence,
      })
      yield* writeIndex({
        nextSeq: index.nextSeq,
        revisions: index.revisions.map((item) => (item.id === id ? updated : item)),
      })
      return updated
    })

    const remove = Effect.fn("HarnessStore.remove")(function* (id: string) {
      yield* requireEnabled()
      const index = yield* readIndex()
      const remaining = index.revisions.filter((item) => item.id !== id)
      if (remaining.length !== index.revisions.length) {
        yield* writeIndex({ nextSeq: index.nextSeq, revisions: remaining })
      }
      const activeRaw = yield* Effect.promise(() => readJsonOptional(activePath))
      if (activeRaw !== undefined && decodeActive(activeRaw).id === id) {
        yield* Effect.promise(() => fsPromises.rm(activePath, { force: true }))
      }
      yield* Effect.promise(() => fsPromises.rm(revisionDir(id), { recursive: true, force: true }))
    })

    const readModeOverride = Effect.fn("HarnessStore.readModeOverride")(function* () {
      if (!(yield* flags.enabled("harness"))) return undefined
      const raw = yield* Effect.promise(() => readJsonOptional(modePath))
      if (raw === undefined) return undefined
      return decodeMode(raw).mode
    })

    const writeModeOverride = Effect.fn("HarnessStore.writeModeOverride")(function* (mode: Harness.Mode) {
      yield* requireEnabled()
      yield* Effect.promise(() =>
        writeAtomic(modePath, JSON.stringify(encodeMode({ mode, updatedAt: Date.now() }), null, 2) + "\n"),
      )
    })

    return Service.of({
      root,
      revisionDir,
      list,
      get,
      active,
      readText,
      create,
      activate,
      deactivate,
      adopt,
      remove,
      readModeOverride,
      writeModeOverride,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, Global.node, Location.node],
})
