import type {
  MarketplaceInstall,
  MarketplaceInstallScope,
  MarketplaceItemInfo,
  MarketplaceItemType,
  MarketplacePreview,
} from "@opencode/client/promise"

export type MarketplaceTypeFilter = "all" | MarketplaceItemType

export type CatalogPhase =
  | { readonly status: "idle" }
  | { readonly status: "loading"; readonly attempt: number }
  | { readonly status: "disabled" }
  | {
      readonly status: "ready"
      readonly items: ReadonlyArray<MarketplaceItemInfo>
      readonly installed: ReadonlyArray<MarketplaceInstall>
    }
  | { readonly status: "error"; readonly message: string }

export type ActionPhase =
  | { readonly status: "idle" }
  | {
      readonly status: "previewing"
      readonly attempt: number
      readonly item: MarketplaceItemInfo
      readonly scope: MarketplaceInstallScope
    }
  | {
      readonly status: "preview-error"
      readonly item: MarketplaceItemInfo
      readonly scope: MarketplaceInstallScope
      readonly message: string
    }
  | {
      readonly status: "confirm-install"
      readonly item: MarketplaceItemInfo
      readonly preview: MarketplacePreview
      readonly scope: MarketplaceInstallScope
    }
  | {
      readonly status: "installing"
      readonly attempt: number
      readonly item: MarketplaceItemInfo
      readonly preview: MarketplacePreview
      readonly scope: MarketplaceInstallScope
    }
  | {
      readonly status: "install-error"
      readonly item: MarketplaceItemInfo
      readonly preview: MarketplacePreview
      readonly scope: MarketplaceInstallScope
      readonly message: string
    }
  | { readonly status: "confirm-remove"; readonly install: MarketplaceInstall }
  | { readonly status: "removing"; readonly attempt: number; readonly install: MarketplaceInstall }
  | { readonly status: "remove-error"; readonly install: MarketplaceInstall; readonly message: string }

export interface MarketplaceState {
  readonly query: string
  readonly typeFilter: MarketplaceTypeFilter
  readonly nextAttempt: number
  readonly catalog: CatalogPhase
  readonly action: ActionPhase
}

export type MarketplaceEvent =
  | { readonly type: "catalog.load" }
  | {
      readonly type: "catalog.loaded"
      readonly attempt: number
      readonly items: ReadonlyArray<MarketplaceItemInfo>
      readonly installed: ReadonlyArray<MarketplaceInstall>
    }
  | { readonly type: "catalog.disabled"; readonly attempt: number }
  | { readonly type: "catalog.failed"; readonly attempt: number; readonly message: string }
  | { readonly type: "search.changed"; readonly query: string }
  | { readonly type: "filter.changed"; readonly typeFilter: MarketplaceTypeFilter }
  | { readonly type: "install.requested"; readonly item: MarketplaceItemInfo; readonly scope: MarketplaceInstallScope }
  | { readonly type: "preview.retry" }
  | { readonly type: "preview.loaded"; readonly attempt: number; readonly preview: MarketplacePreview }
  | { readonly type: "preview.failed"; readonly attempt: number; readonly message: string }
  | { readonly type: "install.confirmed" }
  | { readonly type: "install.succeeded"; readonly attempt: number; readonly install: MarketplaceInstall }
  | { readonly type: "install.failed"; readonly attempt: number; readonly message: string }
  | { readonly type: "remove.requested"; readonly install: MarketplaceInstall }
  | { readonly type: "remove.confirmed" }
  | { readonly type: "remove.succeeded"; readonly attempt: number; readonly id: string; readonly scope: MarketplaceInstallScope }
  | { readonly type: "remove.failed"; readonly attempt: number; readonly message: string }
  | { readonly type: "dialog.closed" }

export type MarketplaceEffect =
  | {
      readonly type: "fetch-catalog"
      readonly attempt: number
      readonly query: string
      readonly typeFilter: MarketplaceTypeFilter
    }
  | {
      readonly type: "fetch-preview"
      readonly attempt: number
      readonly item: MarketplaceItemInfo
      readonly scope: MarketplaceInstallScope
    }
  | {
      readonly type: "perform-install"
      readonly attempt: number
      readonly item: MarketplaceItemInfo
      readonly scope: MarketplaceInstallScope
    }
  | { readonly type: "perform-remove"; readonly attempt: number; readonly install: MarketplaceInstall }

export interface TransitionResult {
  readonly state: MarketplaceState
  readonly effects: ReadonlyArray<MarketplaceEffect>
}

export function createMarketplaceState(): MarketplaceState {
  return {
    query: "",
    typeFilter: "all",
    nextAttempt: 1,
    catalog: { status: "idle" },
    action: { status: "idle" },
  }
}

export function transitionMarketplace(state: MarketplaceState, event: MarketplaceEvent): TransitionResult {
  switch (event.type) {
    case "catalog.load": {
      const attempt = state.nextAttempt
      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          catalog: { status: "loading", attempt },
        },
        effects: [{ type: "fetch-catalog", attempt, query: state.query, typeFilter: state.typeFilter }],
      }
    }
    case "search.changed": {
      if (state.catalog.status === "disabled") return { state, effects: [] }
      const attempt = state.nextAttempt
      return {
        state: {
          ...state,
          query: event.query,
          nextAttempt: attempt + 1,
          catalog: { status: "loading", attempt },
        },
        effects: [{ type: "fetch-catalog", attempt, query: event.query, typeFilter: state.typeFilter }],
      }
    }
    case "filter.changed": {
      if (state.catalog.status === "disabled") return { state, effects: [] }
      const attempt = state.nextAttempt
      return {
        state: {
          ...state,
          typeFilter: event.typeFilter,
          nextAttempt: attempt + 1,
          catalog: { status: "loading", attempt },
        },
        effects: [{ type: "fetch-catalog", attempt, query: state.query, typeFilter: event.typeFilter }],
      }
    }
    case "catalog.loaded": {
      if (state.catalog.status !== "loading" || state.catalog.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          catalog: { status: "ready", items: event.items, installed: event.installed },
        },
        effects: [],
      }
    }
    case "catalog.disabled": {
      if (state.catalog.status !== "loading" || state.catalog.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          catalog: { status: "disabled" },
          action: { status: "idle" },
        },
        effects: [],
      }
    }
    case "catalog.failed": {
      if (state.catalog.status !== "loading" || state.catalog.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          catalog: { status: "error", message: event.message },
        },
        effects: [],
      }
    }
    case "install.requested": {
      const attempt = state.nextAttempt
      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          action: { status: "previewing", attempt, item: event.item, scope: event.scope },
        },
        effects: [{ type: "fetch-preview", attempt, item: event.item, scope: event.scope }],
      }
    }
    case "preview.retry": {
      if (state.action.status !== "preview-error") return { state, effects: [] }
      const attempt = state.nextAttempt
      const { item, scope } = state.action
      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          action: { status: "previewing", attempt, item, scope },
        },
        effects: [{ type: "fetch-preview", attempt, item, scope }],
      }
    }
    case "preview.loaded": {
      if (state.action.status !== "previewing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          action: {
            status: "confirm-install",
            item: state.action.item,
            preview: event.preview,
            scope: state.action.scope,
          },
        },
        effects: [],
      }
    }
    case "preview.failed": {
      if (state.action.status !== "previewing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          action: {
            status: "preview-error",
            item: state.action.item,
            scope: state.action.scope,
            message: event.message,
          },
        },
        effects: [],
      }
    }
    case "install.confirmed": {
      if (state.action.status !== "confirm-install" && state.action.status !== "install-error") {
        return { state, effects: [] }
      }
      const attempt = state.nextAttempt
      const { item, preview, scope } = state.action
      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          action: { status: "installing", attempt, item, preview, scope },
        },
        effects: [{ type: "perform-install", attempt, item, scope }],
      }
    }
    case "install.succeeded": {
      if (state.action.status !== "installing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      const catalog =
        state.catalog.status === "ready"
          ? {
              ...state.catalog,
              installed: [
                ...state.catalog.installed.filter(
                  (entry) => !(entry.id === event.install.id && entry.scope === event.install.scope),
                ),
                event.install,
              ],
            }
          : state.catalog
      return {
        state: {
          ...state,
          catalog,
          action: { status: "idle" },
        },
        effects: [],
      }
    }
    case "install.failed": {
      if (state.action.status !== "installing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          action: {
            status: "install-error",
            item: state.action.item,
            preview: state.action.preview,
            scope: state.action.scope,
            message: event.message,
          },
        },
        effects: [],
      }
    }
    case "remove.requested": {
      return {
        state: {
          ...state,
          action: { status: "confirm-remove", install: event.install },
        },
        effects: [],
      }
    }
    case "remove.confirmed": {
      if (state.action.status !== "confirm-remove" && state.action.status !== "remove-error") {
        return { state, effects: [] }
      }
      const attempt = state.nextAttempt
      const { install } = state.action
      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          action: { status: "removing", attempt, install },
        },
        effects: [{ type: "perform-remove", attempt, install }],
      }
    }
    case "remove.succeeded": {
      if (state.action.status !== "removing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      const catalog =
        state.catalog.status === "ready"
          ? {
              ...state.catalog,
              installed: state.catalog.installed.filter(
                (entry) => !(entry.id === event.id && entry.scope === event.scope),
              ),
            }
          : state.catalog
      return {
        state: {
          ...state,
          catalog,
          action: { status: "idle" },
        },
        effects: [],
      }
    }
    case "remove.failed": {
      if (state.action.status !== "removing" || state.action.attempt !== event.attempt) {
        return { state, effects: [] }
      }
      return {
        state: {
          ...state,
          action: {
            status: "remove-error",
            install: state.action.install,
            message: event.message,
          },
        },
        effects: [],
      }
    }
    case "dialog.closed": {
      return {
        state: {
          ...state,
          action: { status: "idle" },
        },
        effects: [],
      }
    }
  }
}

export function isMarketplaceVisible(state: MarketplaceState): boolean {
  return state.catalog.status !== "disabled"
}

export function findInstalled(state: MarketplaceState, id: string): MarketplaceInstall | undefined {
  if (state.catalog.status !== "ready") return undefined
  return (
    state.catalog.installed.find((entry) => entry.id === id && entry.scope === "project") ??
    state.catalog.installed.find((entry) => entry.id === id)
  )
}
