import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { MarketplaceIntegrity } from "@opencode/core/marketplace/integrity"
import { Effect } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

function endpointUrl(pathname: string, directory: string, query?: Record<string, string>) {
  const url = new URL(pathname, "http://opencode.local")
  url.searchParams.set("location[directory]", directory)
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, value)
  }
  return url
}

describe("marketplace routes", () => {
  it.live("lists sources, searches, previews, installs, lists installed, and removes against a local source", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-marketplace-endpoint-")))
      const skillDir = path.join(tmp.path, "source", "alpha")
      const skillText = "---\nname: alpha\ndescription: Alpha skill\n---\nhello\n"
      yield* Effect.promise(() => fs.mkdir(skillDir, { recursive: true }))
      yield* Effect.promise(() => fs.writeFile(path.join(skillDir, "SKILL.md"), skillText))

      const indexPath = path.join(tmp.path, "source", "index.json")
      const item = {
        id: "alpha-skill",
        type: "skill",
        name: "Alpha Skill",
        description: "Demo marketplace skill",
        version: "1.0.0",
        source: { type: "local", path: "./source/alpha" },
        integrity: MarketplaceIntegrity.digestFiles([{ path: "SKILL.md", bytes: skillText }]),
        files: ["SKILL.md"],
        tags: ["productivity"],
      }
      yield* Effect.promise(() => fs.writeFile(indexPath, JSON.stringify({ schemaVersion: 1, items: [item] })))
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            experimental: { marketplace: true },
            marketplace: { sources: [indexPath] },
          }),
        ),
      )

      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      })

      const sourcesRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/sources", tmp.path)),
      )
      expect(sourcesRes.status).toBe(200)
      const sourcesBody = (yield* Effect.promise(() => sourcesRes.json())) as { data: unknown }
      expect(JSON.stringify(sourcesBody.data)).not.toContain(tmp.path)
      expect(sourcesBody).toMatchObject({
        data: [{ type: "bundled" }, { type: "local" }],
      })

      const searchRes = yield* Effect.promise(() =>
        server.fetch(
          endpointUrl("/api/experimental/marketplace/search", tmp.path, { query: "productivity", type: "skill" }),
        ),
      )
      expect(searchRes.status).toBe(200)
      const searchBody = (yield* Effect.promise(() => searchRes.json())) as { data: Array<{ id: string }> }
      expect(searchBody.data.map((entry) => entry.id)).toEqual(["alpha-skill"])

      const previewRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/preview/alpha-skill", tmp.path)),
      )
      expect(previewRes.status).toBe(200)
      const previewBody = (yield* Effect.promise(() => previewRes.json())) as { data: Record<string, unknown> }
      expect(JSON.stringify(previewBody.data)).not.toContain(tmp.path)
      expect(previewBody.data).toMatchObject({
        id: "alpha-skill",
        type: "skill",
        files: ["SKILL.md"],
      })
      expect("target" in previewBody.data).toBe(false)

      const missingRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/preview/missing-item", tmp.path)),
      )
      expect(missingRes.status).toBe(404)
      expect(yield* Effect.promise(() => missingRes.json())).toMatchObject({ _tag: "MarketplaceItemNotFoundError" })

      const installRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/install", tmp.path), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "alpha-skill", version: "1.0.0", scope: "project" }),
        }),
      )
      expect(installRes.status).toBe(200)
      expect(yield* Effect.promise(() => installRes.json())).toMatchObject({
        data: { id: "alpha-skill", version: "1.0.0", scope: "project" },
      })

      const installedRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/installed", tmp.path)),
      )
      expect(installedRes.status).toBe(200)
      const installedBody = (yield* Effect.promise(() => installedRes.json())) as { data: Array<{ id: string }> }
      expect(installedBody.data.map((entry) => entry.id)).toEqual(["alpha-skill"])

      const removeRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/remove", tmp.path), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: "alpha-skill", scope: "project" }),
        }),
      )
      expect(removeRes.status).toBe(204)

      const afterRemoveRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/installed", tmp.path)),
      )
      expect(afterRemoveRes.status).toBe(200)
      expect(yield* Effect.promise(() => afterRemoveRes.json())).toMatchObject({ data: [] })
    }),
  )

  it.live("maps source errors without leaking paths and respects disabled feature flag", () =>
    Effect.gen(function* () {
      const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-marketplace-errors-")))
      const missingIndex = path.join(tmp.path, "secret-dir", "missing-index.json")
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(tmp.path, "opencode.json"),
          JSON.stringify({
            experimental: { marketplace: true },
            marketplace: { sources: [missingIndex] },
          }),
        ),
      )

      const server = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      })

      const searchRes = yield* Effect.promise(() =>
        server.fetch(endpointUrl("/api/experimental/marketplace/search", tmp.path)),
      )
      expect(searchRes.status).toBe(502)
      const errorText = yield* Effect.promise(() => searchRes.text())
      expect(errorText).not.toContain(tmp.path)
      expect(errorText).not.toContain("secret-dir")
      expect(JSON.parse(errorText)).toMatchObject({ _tag: "MarketplaceSourceError" })

      const disabledTmp = yield* Effect.acquireDisposable(
        Effect.promise(() => tmpdir("opencode-marketplace-disabled-")),
      )
      yield* Effect.promise(() =>
        fs.writeFile(
          path.join(disabledTmp.path, "opencode.json"),
          JSON.stringify({ experimental: { marketplace: false } }),
        ),
      )
      const disabledServer = yield* serveRoutes({
        database: { path: ":memory:" },
        config: { directory: disabledTmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      })
      const disabledRes = yield* Effect.promise(() =>
        disabledServer.fetch(endpointUrl("/api/experimental/marketplace/sources", disabledTmp.path)),
      )
      expect(disabledRes.status).toBe(403)
      expect(yield* Effect.promise(() => disabledRes.json())).toMatchObject({ _tag: "ForbiddenError" })
    }),
  )
})
