import type { MarketplacePreview } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Loader } from "@opencode/ui/loader"
import { Show, type Component } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ActionPhase } from "./machine"
import "./marketplace.css"

function unique(values: ReadonlyArray<string>): string[] {
  return [...new Set(values)]
}

function previewCommands(preview: MarketplacePreview): string[] {
  return unique([
    ...(preview.permissions?.commands ?? []),
    ...(preview.command ? [preview.command.join(" ")] : []),
  ])
}

function previewHosts(preview: MarketplacePreview): string[] {
  return unique([...(preview.urlHost ? [preview.urlHost] : []), ...(preview.permissions?.network ?? [])])
}

function previewEnvNames(preview: MarketplacePreview): string[] {
  return unique([...(preview.permissions?.env ?? []), ...(preview.env ?? [])])
}

function previewEntrypoints(preview: MarketplacePreview): string[] {
  const result: string[] = []
  if (preview.entrypoints?.server) result.push(`server: ${preview.entrypoints.server}`)
  if (preview.entrypoints?.gui) result.push(`gui: ${preview.entrypoints.gui}`)
  if (preview.entrypoints?.tui) result.push(`tui: ${preview.entrypoints.tui}`)
  return result
}

function previewFiles(preview: MarketplacePreview): string[] {
  return unique([...(preview.files ?? []), ...(preview.permissions?.filesystem ?? [])])
}

export const MarketplaceActionDialog: Component<{
  action: ActionPhase
  onConfirmInstall: () => void
  onRetryPreview: () => void
  onConfirmRemove: () => void
  onClose: () => void
}> = (props) => {
  const language = useLanguage()

  const installTitle = () => {
    const action = props.action
    if (
      action.status === "previewing" ||
      action.status === "preview-error" ||
      action.status === "confirm-install" ||
      action.status === "installing" ||
      action.status === "install-error"
    ) {
      return language.t("project.settings.marketplace.preview.title", { name: action.item.name })
    }
    if (
      action.status === "confirm-remove" ||
      action.status === "removing" ||
      action.status === "remove-error"
    ) {
      return language.t("project.settings.marketplace.remove.title", { id: action.install.id })
    }
    return ""
  }

  const busy = () =>
    props.action.status === "previewing" ||
    props.action.status === "installing" ||
    props.action.status === "removing"

  const preview = () => {
    const action = props.action
    if (
      action.status === "confirm-install" ||
      action.status === "installing" ||
      action.status === "install-error"
    ) {
      return action.preview
    }
    return undefined
  }

  return (
    <Dialog size="normal" fit>
      <DialogHeader hideClose={busy()}>
        <DialogTitle>{installTitle()}</DialogTitle>
      </DialogHeader>

      <DialogBody>
        <Show when={props.action.status === "previewing"}>
          <div class="flex items-center gap-2 text-13-regular text-v2-text-text-base" role="status">
            <Loader />
            <span>{language.t("project.settings.marketplace.preview.loading")}</span>
          </div>
        </Show>

        <Show when={props.action.status === "preview-error" ? props.action : undefined}>
          {(err) => (
            <div class="marketplace-error-box" role="alert">
              <span>{err().message}</span>
              <Button size="small" variant="ghost-muted" onClick={() => props.onRetryPreview()}>
                {language.t("common.retry")}
              </Button>
            </div>
          )}
        </Show>

        <Show when={preview()}>
          {(current) => (
            <div class="marketplace-preview-list">
              <p class="marketplace-card-description">{current().description}</p>
              <PreviewRow
                label={language.t("project.settings.marketplace.preview.commands")}
                values={previewCommands(current())}
                empty={language.t("project.settings.marketplace.preview.none")}
              />
              <PreviewRow
                label={language.t("project.settings.marketplace.preview.hosts")}
                values={previewHosts(current())}
                empty={language.t("project.settings.marketplace.preview.none")}
              />
              <PreviewRow
                label={language.t("project.settings.marketplace.preview.env")}
                values={previewEnvNames(current())}
                empty={language.t("project.settings.marketplace.preview.none")}
              />
              <PreviewRow
                label={language.t("project.settings.marketplace.preview.entrypoints")}
                values={previewEntrypoints(current())}
                empty={language.t("project.settings.marketplace.preview.none")}
              />
              <PreviewRow
                label={language.t("project.settings.marketplace.preview.files")}
                values={previewFiles(current())}
                empty={language.t("project.settings.marketplace.preview.none")}
              />
              <Show when={current().riskSummary}>
                {(risk) => (
                  <PreviewRow
                    label={language.t("project.settings.marketplace.preview.risk")}
                    values={[risk()]}
                    empty={language.t("project.settings.marketplace.preview.none")}
                  />
                )}
              </Show>
              <Show when={props.action.status === "install-error" ? props.action : undefined}>
                {(err) => (
                  <div class="marketplace-error-box" role="alert">
                    <span>{err().message}</span>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>

        <Show
          when={
            props.action.status === "confirm-remove" ||
            props.action.status === "removing" ||
            props.action.status === "remove-error"
              ? props.action
              : undefined
          }
        >
          {(current) => (
            <div class="marketplace-preview-list">
              <p class="marketplace-card-description">
                {language.t("project.settings.marketplace.remove.description", {
                  id: current().install.id,
                  version: current().install.version,
                })}
              </p>
              <Show when={current().status === "remove-error" ? current() : undefined}>
                {(err) => (
                  <div class="marketplace-error-box" role="alert">
                    <span>{(err() as { message: string }).message}</span>
                  </div>
                )}
              </Show>
            </div>
          )}
        </Show>
      </DialogBody>

      <DialogFooter>
        <Button size="small" variant="ghost-muted" disabled={busy()} onClick={() => props.onClose()}>
          {language.t("common.cancel")}
        </Button>

        <Show
          when={
            props.action.status === "confirm-install" ||
            props.action.status === "installing" ||
            props.action.status === "install-error"
          }
        >
          <Button
            size="small"
            variant="submit"
            disabled={props.action.status === "installing"}
            aria-busy={props.action.status === "installing"}
            onClick={() => props.onConfirmInstall()}
          >
            {props.action.status === "installing"
              ? language.t("project.settings.marketplace.preview.installing")
              : props.action.status === "install-error"
                ? language.t("common.retry")
                : language.t("project.settings.marketplace.preview.confirm")}
          </Button>
        </Show>

        <Show
          when={
            props.action.status === "confirm-remove" ||
            props.action.status === "removing" ||
            props.action.status === "remove-error"
          }
        >
          <Button
            size="small"
            variant="danger"
            disabled={props.action.status === "removing"}
            aria-busy={props.action.status === "removing"}
            onClick={() => props.onConfirmRemove()}
          >
            {props.action.status === "removing"
              ? language.t("project.settings.marketplace.remove.removing")
              : props.action.status === "remove-error"
                ? language.t("common.retry")
                : language.t("project.settings.marketplace.remove.confirm")}
          </Button>
        </Show>
      </DialogFooter>
    </Dialog>
  )
}

const PreviewRow: Component<{ label: string; values: string[]; empty: string }> = (props) => (
  <div class="marketplace-preview-row">
    <span class="marketplace-preview-label">{props.label}</span>
    <span class="marketplace-preview-values">{props.values.length ? props.values.join(", ") : props.empty}</span>
  </div>
)
