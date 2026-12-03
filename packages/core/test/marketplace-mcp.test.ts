import path from "path"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Document, Info } from "@opencode/schema/config"
import { Marketplace as MarketplaceSchema } from "@opencode/schema/marketplace"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Git } from "@opencode/core/git"
import { Location } from "@opencode/core/location"
import { Marketplace } from "@opencode/core/marketplace"
import { MarketplaceIntegrity } from "@opencode/core/marketplace/integrity"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Exit, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

const decodeInfo = Schema.decodeUnknownSync(Info)
const decodeItem = Schema.decodeUnknownSync(MarketplaceSchema.Item)

const it = testEffect(Layer.empty)

function makeEnv(
  root: string,
  options?: {
    readonly policies?: Array<{ action: "mcp.use"; resource: string; effect: "allow" | "deny" }>
  },
) {
  const projectDir = path.join(root, "project")
  const projectID = Project.ID.make("proj-mcp")
  const loc: Location.Interface = {
    ...location(Location.Ref.make({ directory: AbsolutePath.make(projectDir) })),
    project: {
      id: projectID,
      directory: AbsolutePath.make(projectDir),
      canonical: AbsolutePath.make(projectDir),
    },
  }
  const configEntry = new Document({
    type: "document",
    info: decodeInfo({
      experimental: { marketplace: true, project_overlay: true },
      ...(options?.policies ? { policies: options.policies } : {}),
    }),
  })
  const base = Layer.mergeAll(
    Layer.succeed(
      Global.Service,
      Global.make({
        home: path.join(root, "home"),
        config: path.join(root, "global"),
        cache: path.join(root, "cache"),
        data: path.join(root, "data"),
        state: path.join(root, "state"),
        log: path.join(root, "log"),
      }),
    ),
    Layer.succeed(Location.Service, Location.Service.of(loc)),
    Config.testLayer([configEntry]),
    Flag.testLayer([configEntry]),
    AppNodeBuilder.build(LayerNode.group([FSUtil.node, Git.node, Npm.node, httpClient])),
  )
  return Marketplace.layer.pipe(Layer.provideMerge(base))
}

describe("Marketplace MCP installer", () => {
  it.live("persists to overlay opencode.json preserving comments, handles idempotency, conflict, and remove", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const overlayConfig = path.join(tmp.path, "global", "project", "proj-mcp", "opencode.json")
          const payloadV1 = JSON.stringify({
            type: "local",
            command: ["npx", "-y", "@example/mcp"],
            environment: { API_KEY: "super-secret-value-123" },
          })
          const payloadV2 = JSON.stringify({
            type: "local",
            command: ["npx", "-y", "@example/mcp@2"],
            environment: { API_KEY: "super-secret-value-123" },
          })
          const srcV1 = path.join(tmp.path, "src-v1.json")
          const srcV2 = path.join(tmp.path, "src-v2.json")

          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "project"), { recursive: true })
            await Bun.write(srcV1, payloadV1)
            await Bun.write(srcV2, payloadV2)
            await Bun.write(
              overlayConfig,
              `{\n  // Keep this top comment\n  "mcp": {\n    "servers": {\n      // Keep existing server\n      "existing": {\n        "type": "local",\n        "command": ["echo", "hi"]\n      }\n    }\n  }\n}\n`,
            )
          })

          const itemV1 = decodeItem({
            id: "demo-mcp",
            type: "mcp",
            name: "Demo MCP",
            description: "Demo server",
            version: "1.0.0",
            source: { type: "local", path: srcV1 },
            integrity: MarketplaceIntegrity.digest(payloadV1),
          })
          const itemV2 = decodeItem({
            id: "demo-mcp",
            type: "mcp",
            name: "Demo MCP",
            description: "Demo server v2",
            version: "2.0.0",
            source: { type: "local", path: srcV2 },
            integrity: MarketplaceIntegrity.digest(payloadV2),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service

            // Install writes into overlay preserving comments and existing server.
            yield* market.install(itemV1, { scope: "project" })
            const afterInstall = yield* Effect.promise(() => Bun.file(overlayConfig).text())
            expect(afterInstall).toContain("// Keep this top comment")
            expect(afterInstall).toContain("// Keep existing server")
            expect(afterInstall).toContain('"existing"')
            expect(afterInstall).toContain('"demo-mcp"')

            // Idempotent for identical config.
            yield* market.install(itemV1, { scope: "project" })

            // Different config conflicts without update.
            const conflict = yield* Effect.exit(market.install(itemV2, { scope: "project" }))
            expect(Exit.isFailure(conflict)).toBe(true)

            // Explicit update replaces it.
            yield* market.install(itemV2, { scope: "project", update: true })
            const afterUpdate = yield* Effect.promise(() => Bun.file(overlayConfig).text())
            expect(afterUpdate).toContain("@example/mcp@2")

            // Remove deletes only demo-mcp, keeping existing server and comments.
            yield* market.remove(itemV2.id, "project")
            const afterRemove = yield* Effect.promise(() => Bun.file(overlayConfig).text())
            expect(afterRemove).toContain("// Keep this top comment")
            expect(afterRemove).toContain('"existing"')
            expect(afterRemove).not.toContain('"demo-mcp"')
          }).pipe(Effect.provide(makeEnv(tmp.path)))
        }),
      ),
    ),
  )

  it.live("redacts env and header values in preview and rejects invalid config shapes", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const localPayload = JSON.stringify({
            type: "local",
            command: ["uvx", "mcp-server", "--flag"],
            environment: { SECRET_TOKEN: "do-not-leak-me" },
          })
          const remotePayload = JSON.stringify({
            type: "remote",
            url: "https://mcp.example.com/sse?token=secret-query",
            headers: { Authorization: "Bearer top-secret-bearer" },
          })
          const badPayload = JSON.stringify({
            type: "stdio",
            command: "not-an-array",
          })

          const localFile = path.join(tmp.path, "local.json")
          const remoteFile = path.join(tmp.path, "remote.json")
          const badFile = path.join(tmp.path, "bad.json")

          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "project"), { recursive: true })
            await Bun.write(localFile, localPayload)
            await Bun.write(remoteFile, remotePayload)
            await Bun.write(badFile, badPayload)
          })

          const localItem = decodeItem({
            id: "local-mcp",
            type: "mcp",
            name: "Local MCP",
            description: "Local server",
            version: "1.0.0",
            source: { type: "local", path: localFile },
            integrity: MarketplaceIntegrity.digest(localPayload),
          })
          const remoteItem = decodeItem({
            id: "remote-mcp",
            type: "mcp",
            name: "Remote MCP",
            description: "Remote server",
            version: "1.0.0",
            source: { type: "local", path: remoteFile },
            integrity: MarketplaceIntegrity.digest(remotePayload),
          })
          const badItem = decodeItem({
            id: "bad-mcp",
            type: "mcp",
            name: "Bad MCP",
            description: "Invalid shape",
            version: "1.0.0",
            source: { type: "local", path: badFile },
            integrity: MarketplaceIntegrity.digest(badPayload),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service

            const localPreview = yield* market.preview(localItem, "project")
            expect(localPreview.command).toEqual(["uvx", "mcp-server", "--flag"])
            expect(localPreview.env).toEqual(["SECRET_TOKEN"])
            expect(localPreview.riskSummary).toContain("uvx")
            expect(JSON.stringify(localPreview)).not.toContain("do-not-leak-me")

            const remotePreview = yield* market.preview(remoteItem, "project")
            expect(remotePreview.urlHost).toBe("mcp.example.com")
            expect(remotePreview.headers).toEqual(["Authorization"])
            expect(remotePreview.riskSummary).toContain("mcp.example.com")
            expect(JSON.stringify(remotePreview)).not.toContain("top-secret-bearer")
            expect(JSON.stringify(remotePreview)).not.toContain("secret-query")

            const invalid = yield* Effect.exit(market.install(badItem, { scope: "project" }))
            expect(Exit.isFailure(invalid)).toBe(true)
          }).pipe(Effect.provide(makeEnv(tmp.path)))
        }),
      ),
    ),
  )

  it.live("respects ManagedPolicy mcp.use denial without writing overlay config", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const payload = JSON.stringify({
            type: "local",
            command: ["node", "server.js"],
          })
          const srcFile = path.join(tmp.path, "server.json")
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "project"), { recursive: true })
            await Bun.write(srcFile, payload)
          })

          const item = decodeItem({
            id: "blocked-mcp",
            type: "mcp",
            name: "Blocked MCP",
            description: "Denied by policy",
            version: "1.0.0",
            source: { type: "local", path: srcFile },
            integrity: MarketplaceIntegrity.digest(payload),
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const exit = yield* Effect.exit(market.install(item, { scope: "project" }))
            expect(Exit.isFailure(exit)).toBe(true)

            const overlayConfig = path.join(tmp.path, "global", "project", "proj-mcp", "opencode.json")
            const exists = yield* Effect.promise(() => Bun.file(overlayConfig).exists())
            expect(exists).toBe(false)
            expect(yield* market.list()).toEqual([])
          }).pipe(
            Effect.provide(
              makeEnv(tmp.path, {
                policies: [{ action: "mcp.use", resource: "blocked-*", effect: "deny" }],
              }),
            ),
          )
        }),
      ),
    ),
  )
})
