export * as Marketplace from "./marketplace.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const ItemType = Schema.Literals(["mcp", "skill", "plugin", "bundle"]).annotate({
  identifier: "Marketplace.ItemType",
  description: "The kind of entry a marketplace index lists.",
})
export type ItemType = typeof ItemType.Type

export const ID = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u)).pipe(
  Schema.brand("Marketplace.ID"),
  Schema.annotate({
    identifier: "Marketplace.ID",
    description: "A safe slug: lowercase alphanumerics, dots, underscores and hyphens, never a path.",
  }),
)
export type ID = typeof ID.Type

export const Integrity = Schema.String.pipe(
  Schema.annotate({
    identifier: "Marketplace.Integrity",
    description: "A content digest as sha256: followed by 64 lowercase hex characters.",
  }),
  Schema.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/u)),
)
export type Integrity = typeof Integrity.Type

export interface HttpSource extends Schema.Schema.Type<typeof HttpSource> {}
export const HttpSource = Schema.Struct({
  type: Schema.tag("http"),
  base: Schema.String.annotate({ description: "Base URL that serves the item and its files." }),
}).annotate({ identifier: "Marketplace.HttpSource" })

export interface GitSource extends Schema.Schema.Type<typeof GitSource> {}
export const GitSource = Schema.Struct({
  type: Schema.tag("git"),
  repository: Schema.String.annotate({ description: "Repository URL or spec the item is fetched from." }),
  ref: Schema.String.pipe(optional).annotate({ description: "Branch, tag or commit to check out." }),
}).annotate({ identifier: "Marketplace.GitSource" })

export interface NpmSource extends Schema.Schema.Type<typeof NpmSource> {}
export const NpmSource = Schema.Struct({
  type: Schema.tag("npm"),
  package: Schema.String.annotate({ description: "npm package name that provides the item." }),
}).annotate({ identifier: "Marketplace.NpmSource" })

export interface LocalSource extends Schema.Schema.Type<typeof LocalSource> {}
export const LocalSource = Schema.Struct({
  type: Schema.tag("local"),
  path: Schema.String.annotate({ description: "Local path that provides the item." }),
}).annotate({ identifier: "Marketplace.LocalSource" })

export type Source = HttpSource | GitSource | NpmSource | LocalSource
export const Source = Schema.Union([HttpSource, GitSource, NpmSource, LocalSource]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Marketplace.Source" }),
)

export interface Permissions extends Schema.Schema.Type<typeof Permissions> {}
export const Permissions = Schema.Struct({
  commands: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Command names the item may run.",
  }),
  network: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Host names the item may reach.",
  }),
  env: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Environment variable names the item may read. Never store values here.",
  }),
  filesystem: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Path names the item may access.",
  }),
}).annotate({ identifier: "Marketplace.Permissions" })

export interface Requirement extends Schema.Schema.Type<typeof Requirement> {}
export const Requirement = Schema.Struct({
  minVersion: Schema.String.pipe(optional).annotate({
    description: "Minimum OpenCode version that can install the item.",
  }),
  platforms: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Platforms the item supports, such as linux, darwin or win32.",
  }),
}).annotate({ identifier: "Marketplace.Requirement" })

export interface ItemInfo extends Schema.Schema.Type<typeof ItemInfo> {}
export const ItemInfo = Schema.Struct({
  id: ID,
  type: ItemType,
  name: Schema.String,
  description: Schema.String,
  version: Schema.String,
  source: Source,
  integrity: Integrity,
  publisher: Schema.String.pipe(optional),
  homepage: Schema.String.pipe(optional),
  permissions: Permissions.pipe(optional),
  requirements: Requirement.pipe(optional),
  tags: Schema.String.pipe(Schema.Array, optional),
  files: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Files the item provides. Required for skill and bundle items, and must include SKILL.md or <id>.md.",
  }),
}).annotate({ identifier: "Marketplace.ItemInfo" })

export interface Item extends Schema.Schema.Type<typeof Item> {}
export const Item = ItemInfo.annotate({ identifier: "Marketplace.Item" }).check(
  Schema.makeFilter((item) => {
    if (item.type !== "skill" && item.type !== "bundle") return undefined
    if (item.files === undefined) return `${item.type} items must list files including SKILL.md or ${item.id}.md`
    return item.files.includes("SKILL.md") || item.files.includes(`${item.id}.md`)
      ? undefined
      : `${item.type} items must include SKILL.md or ${item.id}.md in files`
  }),
)

export interface Index extends Schema.Schema.Type<typeof Index> {}
export const Index = Schema.Struct({
  schemaVersion: Schema.Literal(1).annotate({
    description: "Index format version. Only 1 is currently accepted.",
  }),
  items: Schema.Array(Item),
}).annotate({ identifier: "Marketplace.Index" })

export const InstallScope = Schema.Literals(["global", "project"]).annotate({
  identifier: "Marketplace.InstallScope",
  description: "Whether an install applies to every project or only the current one.",
})
export type InstallScope = typeof InstallScope.Type

export interface Install extends Schema.Schema.Type<typeof Install> {}
export const Install = Schema.Struct({
  id: ID,
  version: Schema.String,
  type: ItemType,
  integrity: Integrity,
  scope: InstallScope,
  installedAt: NonNegativeInt.annotate({ description: "Epoch milliseconds when the item was installed." }),
  source: Source,
}).annotate({ identifier: "Marketplace.Install" })

export interface Lock extends Schema.Schema.Type<typeof Lock> {}
export const Lock = Schema.Struct({
  schemaVersion: Schema.Literal(1).annotate({
    description: "Lock format version. Only 1 is currently accepted.",
  }),
  installs: Schema.Array(Install),
}).annotate({ identifier: "Marketplace.Lock" })

export interface BundledSource extends Schema.Schema.Type<typeof BundledSource> {}
export const BundledSource = Schema.Struct({
  type: Schema.tag("bundled"),
}).annotate({ identifier: "Marketplace.BundledSource" })

export interface SanitizedHttpSource extends Schema.Schema.Type<typeof SanitizedHttpSource> {}
export const SanitizedHttpSource = Schema.Struct({
  type: Schema.tag("http"),
  url: Schema.String.annotate({ description: "Sanitized HTTP(S) URL of the marketplace index." }),
}).annotate({ identifier: "Marketplace.SanitizedHttpSource" })

export interface SanitizedLocalSource extends Schema.Schema.Type<typeof SanitizedLocalSource> {}
export const SanitizedLocalSource = Schema.Struct({
  type: Schema.tag("local"),
}).annotate({ identifier: "Marketplace.SanitizedLocalSource" })

export type SourceInfo = BundledSource | SanitizedHttpSource | GitSource | SanitizedLocalSource
export const SourceInfo = Schema.Union([BundledSource, SanitizedHttpSource, GitSource, SanitizedLocalSource]).pipe(
  Schema.toTaggedUnion("type"),
  Schema.annotate({ identifier: "Marketplace.SourceInfo" }),
)

export interface PreviewEntrypoints extends Schema.Schema.Type<typeof PreviewEntrypoints> {}
export const PreviewEntrypoints = Schema.Struct({
  server: Schema.String.pipe(optional),
  gui: Schema.String.pipe(optional),
  tui: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.PreviewEntrypoints" })

export interface Preview extends Schema.Schema.Type<typeof Preview> {}
export const Preview = Schema.Struct({
  id: ID,
  type: ItemType,
  name: Schema.String,
  description: Schema.String,
  files: Schema.String.pipe(Schema.Array, optional),
  permissions: Permissions.pipe(optional),
  command: Schema.String.pipe(Schema.Array, optional),
  urlHost: Schema.String.pipe(optional),
  env: Schema.String.pipe(Schema.Array, optional),
  headers: Schema.String.pipe(Schema.Array, optional),
  spec: Schema.String.pipe(optional),
  version: Schema.String.pipe(optional),
  entrypoints: PreviewEntrypoints.pipe(optional),
  riskSummary: Schema.String.pipe(optional),
}).annotate({ identifier: "Marketplace.Preview" })
