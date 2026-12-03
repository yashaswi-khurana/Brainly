import { describe, expect, test } from "bun:test"
import type { MarketplaceInstall, MarketplaceItemInfo, MarketplacePreview } from "@opencode/client/promise"
import {
  createMarketplaceState,
  findInstalled,
  isMarketplaceVisible,
  transitionMarketplace,
} from "./machine"

const demoItem: MarketplaceItemInfo = {
  id: "demo-mcp",
  type: "mcp",
  name: "Demo MCP",
  description: "Demo server",
  version: "1.0.0",
  publisher: "OpenCode",
  source: { type: "npm", package: "@example/demo" },
  integrity: "sha256:" + "a".repeat(64),
}

const demoPreview: MarketplacePreview = {
  id: "demo-mcp",
  type: "mcp",
  name: "Demo MCP",
  description: "Demo server",
  version: "1.0.0",
  command: ["npx", "-y", "@example/demo"],
  urlHost: "api.example.com",
  env: ["DEMO_API_KEY"],
  files: ["SKILL.md"],
  entrypoints: { server: "dist/server.js" },
}

const demoInstall: MarketplaceInstall = {
  id: "demo-mcp",
  version: "1.0.0",
  type: "mcp",
  integrity: "sha256:" + "a".repeat(64),
  scope: "project",
  installedAt: 1700000000000,
  source: demoItem.source,
}

describe("marketplace machine", () => {
  test("hides everything when disabled by feature flag", () => {
    const start = createMarketplaceState()
    const loaded = transitionMarketplace(start, { type: "catalog.load" })
    expect(loaded.state.catalog.status).toBe("loading")
    const attempt = loaded.state.catalog.status === "loading" ? loaded.state.catalog.attempt : 0

    const disabled = transitionMarketplace(loaded.state, { type: "catalog.disabled", attempt })
    expect(isMarketplaceVisible(disabled.state)).toBe(false)
    expect(disabled.state.catalog.status).toBe("disabled")

    // Search/filter changes stay no-ops once disabled.
    const searched = transitionMarketplace(disabled.state, { type: "search.changed", query: "demo" })
    expect(searched.effects).toEqual([])
    expect(searched.state).toBe(disabled.state)
  })

  test("rejects stale catalog and action attempts", () => {
    const first = transitionMarketplace(createMarketplaceState(), { type: "catalog.load" })
    const second = transitionMarketplace(first.state, { type: "search.changed", query: "demo" })
    const staleAttempt = first.state.catalog.status === "loading" ? first.state.catalog.attempt : 0
    const currentAttempt = second.state.catalog.status === "loading" ? second.state.catalog.attempt : 0

    const ignored = transitionMarketplace(second.state, {
      type: "catalog.loaded",
      attempt: staleAttempt,
      items: [],
      installed: [],
    })
    expect(ignored.state).toBe(second.state)

    const ready = transitionMarketplace(second.state, {
      type: "catalog.loaded",
      attempt: currentAttempt,
      items: [demoItem],
      installed: [],
    })
    expect(ready.state.catalog.status).toBe("ready")
    expect(findInstalled(ready.state, "demo-mcp")).toBeUndefined()
  })

  test("handles preview -> confirm -> install error -> retry -> installed, then remove", () => {
    const loaded = transitionMarketplace(createMarketplaceState(), { type: "catalog.load" })
    const catalogAttempt = loaded.state.catalog.status === "loading" ? loaded.state.catalog.attempt : 0
    const ready = transitionMarketplace(loaded.state, {
      type: "catalog.loaded",
      attempt: catalogAttempt,
      items: [demoItem],
      installed: [],
    })

    const req = transitionMarketplace(ready.state, {
      type: "install.requested",
      item: demoItem,
      scope: "project",
    })
    expect(req.state.action.status).toBe("previewing")
    const previewAttempt = req.state.action.status === "previewing" ? req.state.action.attempt : 0

    const previewed = transitionMarketplace(req.state, {
      type: "preview.loaded",
      attempt: previewAttempt,
      preview: demoPreview,
    })
    expect(previewed.state.action.status).toBe("confirm-install")

    const confirming = transitionMarketplace(previewed.state, { type: "install.confirmed" })
    expect(confirming.state.action.status).toBe("installing")
    const installAttempt1 = confirming.state.action.status === "installing" ? confirming.state.action.attempt : 0

    const failed = transitionMarketplace(confirming.state, {
      type: "install.failed",
      attempt: installAttempt1,
      message: "Network timeout",
    })
    expect(failed.state.action.status).toBe("install-error")

    const retrying = transitionMarketplace(failed.state, { type: "install.confirmed" })
    expect(retrying.state.action.status).toBe("installing")
    const installAttempt2 = retrying.state.action.status === "installing" ? retrying.state.action.attempt : 0

    const installed = transitionMarketplace(retrying.state, {
      type: "install.succeeded",
      attempt: installAttempt2,
      install: demoInstall,
    })
    expect(installed.state.action.status).toBe("idle")
    expect(findInstalled(installed.state, "demo-mcp")).toEqual(demoInstall)

    const removeReq = transitionMarketplace(installed.state, {
      type: "remove.requested",
      install: demoInstall,
    })
    expect(removeReq.state.action.status).toBe("confirm-remove")

    const removing = transitionMarketplace(removeReq.state, { type: "remove.confirmed" })
    expect(removing.state.action.status).toBe("removing")
    const removeAttempt = removing.state.action.status === "removing" ? removing.state.action.attempt : 0

    const removed = transitionMarketplace(removing.state, {
      type: "remove.succeeded",
      attempt: removeAttempt,
      id: "demo-mcp",
      scope: "project",
    })
    expect(removed.state.action.status).toBe("idle")
    expect(findInstalled(removed.state, "demo-mcp")).toBeUndefined()
  })
})
