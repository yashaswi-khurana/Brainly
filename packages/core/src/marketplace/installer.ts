export * as MarketplaceInstaller from "./installer.js"

import type { HttpClient } from "effect/http"
import type { Config } from "../config.js"
import type { Git } from "../git.js"
import type { Location } from "../location.js"
import type { FSUtil } from "@opencode/util/fs-util"
import type { Global } from "@opencode/util/global"
import type { Npm } from "@opencode/util/npm"
import { Context, Effect, Schema } from "effect"
import type { Marketplace } from "@opencode/schema/marketplace"
import type { AbsolutePath } from "../schema.js"
import type { MarketplaceIntegrity } from "./integrity.js"

export class DisabledError extends Schema.TaggedError<DisabledError>()("Marketplace.DisabledError", {}) {
  override get message() {
    return "Marketplace is disabled by feature flag"
  }
}

export class UnsupportedTypeError extends Schema.TaggedError<UnsupportedTypeError>()(
  "Marketplace.UnsupportedTypeError",
  {
    type: Schema.String,
  },
) {
  override get message() {
    return `No marketplace installer registered for type "${this.type}"`
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Marketplace.NotFoundError", {
  id: Schema.String,
  version: Schema.optional(Schema.String),
}) {
  override get message() {
    return this.version
      ? `Marketplace item "${this.id}@${this.version}" was not found`
      : `Marketplace item "${this.id}" was not found`
  }
}

export class SourceError extends Schema.TaggedError<SourceError>()("Marketplace.SourceError", {
  source: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class InvalidItemError extends Schema.TaggedError<InvalidItemError>()("Marketplace.InvalidItemError", {
  id: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Invalid marketplace item "${this.id}": ${this.reason}`
  }
}

export class InstallConflictError extends Schema.TaggedError<InstallConflictError>()(
  "Marketplace.InstallConflictError",
  {
    id: Schema.String,
    installedVersion: Schema.String,
    requestedVersion: Schema.String,
  },
) {
  override get message() {
    return `Marketplace item "${this.id}" is already installed at version ${this.installedVersion}; pass update to replace with ${this.requestedVersion}`
  }
}

export class PolicyDeniedError extends Schema.TaggedError<PolicyDeniedError>()("Marketplace.PolicyDeniedError", {
  id: Schema.String,
  action: Schema.String,
  reason: Schema.String,
}) {
  override get message() {
    return `Marketplace item "${this.id}" denied by policy (${this.action}): ${this.reason}`
  }
}

export type MarketplaceError =
  | DisabledError
  | UnsupportedTypeError
  | NotFoundError
  | SourceError
  | InvalidItemError
  | InstallConflictError
  | PolicyDeniedError
  | MarketplaceIntegrity.MismatchError

export interface InstallInput {
  readonly item: Marketplace.Item
  readonly scope: Marketplace.InstallScope
  readonly update?: boolean
}

export interface RemoveInput {
  readonly id: Marketplace.ID
  readonly scope: Marketplace.InstallScope
  readonly install?: Marketplace.Install
}

export interface Preview {
  readonly id: Marketplace.ID
  readonly type: Marketplace.ItemType
  readonly name: string
  readonly description: string
  readonly target: AbsolutePath
  readonly files?: readonly string[]
  readonly permissions?: Marketplace.Permissions
  readonly command?: readonly string[]
  readonly urlHost?: string
  readonly env?: readonly string[]
  readonly headers?: readonly string[]
  readonly spec?: string
  readonly version?: string
  readonly entrypoints?: {
    readonly server?: string
    readonly gui?: string
    readonly tui?: string
  }
  readonly riskSummary?: string
}

export type InstallerEnv =
  | FSUtil.Service
  | Global.Service
  | Location.Service
  | Config.Service
  | Git.Service
  | Npm.Service
  | HttpClient.HttpClient

export interface Installer<R = InstallerEnv> {
  readonly install: (input: InstallInput) => Effect.Effect<void, MarketplaceError, R>
  readonly remove: (input: RemoveInput) => Effect.Effect<void, MarketplaceError, R>
  readonly preview: (
    item: Marketplace.Item,
    scope?: Marketplace.InstallScope,
  ) => Effect.Effect<Preview, MarketplaceError, R>
}

export type InstallerMap<R = InstallerEnv> = Partial<Record<Marketplace.ItemType, Installer<R>>>

export class Registry extends Context.Service<Registry, InstallerMap>()(
  "@opencode/Marketplace/Installers",
) {}
