import { isForbiddenError } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Loader } from "@opencode/ui/loader"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack, type Component } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { ExtensionLoadFailed } from "@/settings/extension-load"
import { SettingsList } from "@/settings/list"
import {
  createMarketplaceState,
  findInstalled,
  isMarketplaceVisible,
  transitionMarketplace,
  type MarketplaceEffect,
  type MarketplaceEvent,
  type MarketplaceTypeFilter,
} from "./machine"
import { MarketplaceActionDialog } from "./preview-dialog"
import "./marketplace.css"

const FILTER_OPTIONS: ReadonlyArray<{
  readonly value: MarketplaceTypeFilter
  readonly labelKey:
    | "project.settings.marketplace.filter.all"
    | "project.settings.marketplace.filter.mcp"
    | "project.settings.marketplace.filter.skill"
    | "project.settings.marketplace.filter.plugin"
    | "project.settings.marketplace.filter.bundle"
}> = [
  { value: "all", labelKey: "project.settings.marketplace.filter.all" },
  { value: "mcp", labelKey: "project.settings.marketplace.filter.mcp" },
  { value: "skill", labelKey: "project.settings.marketplace.filter.skill" },
  { value: "plugin", labelKey: "project.settings.marketplace.filter.plugin" },
  { value: "bundle", labelKey: "project.settings.marketplace.filter.bundle" },
]

export const ProjectMarketplace: Component<{ directory: string }> = (props) => {
  const language = useLanguage()
  const serverSDK = useServerSDK()
  const dialog = useDialog()
  const [state, setState] = createSignal(createMarketplaceState())
  let catalogController: AbortController | undefined
  let actionController: AbortController | undefined

  const dispatch = (event: MarketplaceEvent) => {
    const previous = untrack(state)
    const next = transitionMarketplace(previous, event)
    if (next.state !== previous) setState(() => next.state)
    next.effects.forEach(runEffect)
  }

  const runEffect = (effect: MarketplaceEffect) => {
    const location = { directory: props.directory }

    if (effect.type === "fetch-catalog") {
      catalogController?.abort()
      const controller = new AbortController()
      catalogController = controller
      const type = effect.typeFilter === "all" ? undefined : effect.typeFilter
      const query = effect.query.trim() || undefined

      void Promise.all([
        serverSDK.api.experimental.marketplace.search(
          { location, query, type },
          { signal: controller.signal },
        ),
        serverSDK.api.experimental.marketplace.installed({ location }, { signal: controller.signal }),
      ]).then(
        ([searchRes, installedRes]) => {
          dispatch({
            type: "catalog.loaded",
            attempt: effect.attempt,
            items: searchRes.data,
            installed: installedRes.data,
          })
        },
        (error) => {
          if (controller.signal.aborted) return
          if (isForbiddenError(error)) {
            dispatch({ type: "catalog.disabled", attempt: effect.attempt })
            return
          }
          dispatch({
            type: "catalog.failed",
            attempt: effect.attempt,
            message: formatServerError(error, language.t),
          })
        },
      )
      return
    }

    if (effect.type === "fetch-preview") {
      actionController?.abort()
      const controller = new AbortController()
      actionController = controller
      void serverSDK.api.experimental.marketplace
        .preview(
          { id: effect.item.id, location, version: effect.item.version, scope: effect.scope },
          { signal: controller.signal },
        )
        .then(
          (res) => dispatch({ type: "preview.loaded", attempt: effect.attempt, preview: res.data }),
          (error) => {
            if (controller.signal.aborted) return
            dispatch({
              type: "preview.failed",
              attempt: effect.attempt,
              message: formatServerError(error, language.t),
            })
          },
        )
      return
    }

    if (effect.type === "perform-install") {
      actionController?.abort()
      const controller = new AbortController()
      actionController = controller
      void serverSDK.api.experimental.marketplace
        .install(
          { id: effect.item.id, version: effect.item.version, scope: effect.scope, location },
          { signal: controller.signal },
        )
        .then(
          (res) => {
            dispatch({ type: "install.succeeded", attempt: effect.attempt, install: res.data })
            dialog.close()
          },
          (error) => {
            if (controller.signal.aborted) return
            dispatch({
              type: "install.failed",
              attempt: effect.attempt,
              message: formatServerError(error, language.t),
            })
          },
        )
      return
    }

    if (effect.type === "perform-remove") {
      actionController?.abort()
      const controller = new AbortController()
      actionController = controller
      void serverSDK.api.experimental.marketplace
        .remove(
          { id: effect.install.id, scope: effect.install.scope, location },
          { signal: controller.signal },
        )
        .then(
          () => {
            dispatch({
              type: "remove.succeeded",
              attempt: effect.attempt,
              id: effect.install.id,
              scope: effect.install.scope,
            })
            dialog.close()
          },
          (error) => {
            if (controller.signal.aborted) return
            dispatch({
              type: "remove.failed",
              attempt: effect.attempt,
              message: formatServerError(error, language.t),
            })
          },
        )
    }
  }

  createEffect(() => {
    void props.directory
    if (serverSDK.connection.status() !== "connected") return
    untrack(() => dispatch({ type: "catalog.load" }))
  })

  onCleanup(() => {
    catalogController?.abort()
    actionController?.abort()
  })

  const openActionDialog = () => {
    dialog.show(
      () => (
        <MarketplaceActionDialog
          action={state().action}
          onConfirmInstall={() => dispatch({ type: "install.confirmed" })}
          onRetryPreview={() => dispatch({ type: "preview.retry" })}
          onConfirmRemove={() => dispatch({ type: "remove.confirmed" })}
          onClose={() => {
            actionController?.abort()
            dispatch({ type: "dialog.closed" })
            dialog.close()
          }}
        />
      ),
      () => {
        actionController?.abort()
        dispatch({ type: "dialog.closed" })
      },
    )
  }

  const readyCatalog = createMemo(() => {
    const catalog = state().catalog
    return catalog.status === "ready" ? catalog : undefined
  })

  return (
    <Show when={isMarketplaceVisible(state())}>
      <section class="marketplace-section" aria-label={language.t("project.settings.marketplace.title")}>
        <div class="project-settings-extension-section-copy">
          <span>{language.t("project.settings.marketplace.title")}</span>
          <span class="project-settings-extension-empty-description">
            {language.t("project.settings.marketplace.description")}
          </span>
        </div>

        <div class="marketplace-toolbar">
          <input
            type="search"
            class="marketplace-search-input"
            aria-label={language.t("project.settings.marketplace.search.label")}
            placeholder={language.t("project.settings.marketplace.search.placeholder")}
            value={state().query}
            onInput={(event) => dispatch({ type: "search.changed", query: event.currentTarget.value })}
          />
          <div class="marketplace-filters" role="group" aria-label={language.t("project.settings.marketplace.title")}>
            <For each={FILTER_OPTIONS}>
              {(option) => (
                <button
                  type="button"
                  class="marketplace-filter-pill"
                  data-selected={state().typeFilter === option.value}
                  aria-pressed={state().typeFilter === option.value}
                  onClick={() => dispatch({ type: "filter.changed", typeFilter: option.value })}
                >
                  {language.t(option.labelKey)}
                </button>
              )}
            </For>
          </div>
        </div>

        <Show when={state().catalog.status === "loading"}>
          <div class="flex items-center gap-2 text-13-regular text-v2-text-text-muted" role="status">
            <Loader />
            <span>{language.t("common.loading")}</span>
          </div>
        </Show>

        <Show when={state().catalog.status === "error" ? state().catalog : undefined}>
          <ExtensionLoadFailed
            message={language.t("project.settings.marketplace.loadFailed")}
            retry={language.t("common.retry")}
            onRetry={() => dispatch({ type: "catalog.load" })}
          />
        </Show>

        <Show when={readyCatalog()}>
          {(ready) => (
            <Show
              when={ready().items.length > 0}
              fallback={
                <div class="project-settings-extension-section-copy">
                  <span>{language.t("project.settings.marketplace.empty.title")}</span>
                  <span class="project-settings-extension-empty-description">
                    {language.t("project.settings.marketplace.empty.description")}
                  </span>
                </div>
              }
            >
              <SettingsList variant="catalog">
                <For each={ready().items}>
                  {(item) => {
                    const installed = () => findInstalled(state(), item.id)
                    return (
                      <div class="marketplace-card">
                        <div class="marketplace-card-copy">
                          <div class="marketplace-card-header">
                            <span class="marketplace-card-name">{item.name}</span>
                            <span class="marketplace-card-meta">
                              {item.type} · {item.version}
                              {item.publisher ? ` · ${item.publisher}` : ""}
                            </span>
                          </div>
                          <span class="marketplace-card-description">{item.description}</span>
                        </div>

                        <div class="marketplace-card-actions">
                          <Show
                            when={installed()}
                            fallback={
                              <Button
                                size="small"
                                variant="outline"
                                onClick={() => {
                                  dispatch({ type: "install.requested", item, scope: "project" })
                                  openActionDialog()
                                }}
                              >
                                {language.t("project.settings.marketplace.install")}
                              </Button>
                            }
                          >
                            {(entry) => (
                              <>
                                <span class="marketplace-card-meta">
                                  {language.t("project.settings.marketplace.installed")}
                                </span>
                                <Button
                                  size="small"
                                  variant="ghost-muted"
                                  onClick={() => {
                                    dispatch({ type: "remove.requested", install: entry() })
                                    openActionDialog()
                                  }}
                                >
                                  {language.t("project.settings.marketplace.remove")}
                                </Button>
                              </>
                            )}
                          </Show>
                        </div>
                      </div>
                    )
                  }}
                </For>
              </SettingsList>
            </Show>
          )}
        </Show>
      </section>
    </Show>
  )
}
