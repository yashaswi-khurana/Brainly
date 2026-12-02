import path from "path"
import fs from "fs/promises"
import { describe, expect } from "bun:test"
import { Info } from "@opencode/schema/config"
import { Marketplace as MarketplaceSchema } from "@opencode/schema/marketplace"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { ConfigSkillPlugin } from "@opencode/core/config/plugin/skill"
import { Credential } from "@opencode/core/credential"
import { Git } from "@opencode/core/git"
import { Location } from "@opencode/core/location"
import { Marketplace } from "@opencode/core/marketplace"
import { MarketplaceIntegrity } from "@opencode/core/marketplace/integrity"
import { MarketplaceSkill } from "@opencode/core/marketplace/skill"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { WellKnown } from "@opencode/core/wellknown"
import { Global } from "@opencode/util/global"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer, Schema } from "effect"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"
import { emptyCredentialNode, emptyWellknownNode } from "./fixture/config-nodes"
import { initRepo } from "./fixture/git"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { makePluginTestLayer } from "./plugin/fixture"

const decodeItem = Schema.decodeUnknownSync(MarketplaceSchema.Item)
const decodeInfo = Schema.decodeUnknownSync(Info)

const it = testEffect(Layer.empty)

function liveOverlayEnv(root: string, projectDir: string) {
  const projectID = Project.ID.make("proj-market")
  const loc: Location.Interface = {
    ...location(Location.Ref.make({ directory: AbsolutePath.make(projectDir) })),
    project: {
      id: projectID,
      directory: AbsolutePath.make(projectDir),
      canonical: AbsolutePath.make(projectDir),
    },
  }
  const base = makePluginTestLayer(undefined, undefined, [
    Config.node.replace(Config.configured({ global: true, system: false })),
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(loc))),
    Global.node.replace(
      Global.layerWith({
        home: path.join(root, "home"),
        config: path.join(root, "global"),
        cache: path.join(root, "cache"),
        data: path.join(root, "data"),
        state: path.join(root, "state"),
        log: path.join(root, "log"),
      }),
    ),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
  ])
  return Marketplace.layer.pipe(
    Layer.provideMerge(Layer.merge(base, AppNodeBuilder.build(LayerNode.group([Git.node, httpClient])))),
  )
}

describe("Marketplace skill installer", () => {
  it.live("installs local skill into project overlay and config watcher discovers and removes it without manual reload", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const projectDir = path.join(tmp.path, "project")
          const sourceDir = path.join(tmp.path, "skill-src")
          const skillBody = "---\nname: helper\ndescription: Frontmatter helper\n---\nUse this helper."
          const helperRef = "Extra reference"
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "home"), { recursive: true })
            await fs.mkdir(path.join(tmp.path, "global", "project", "proj-market"), { recursive: true })
            await fs.mkdir(projectDir, { recursive: true })
            await Bun.write(
              path.join(projectDir, "opencode.json"),
              JSON.stringify(decodeInfo({ shell: "initial", experimental: { project_overlay: true, marketplace: true } })),
            )
            await Bun.write(path.join(sourceDir, "SKILL.md"), skillBody)
            await Bun.write(path.join(sourceDir, "references", "guide.md"), helperRef)
          })

          const integrity = MarketplaceIntegrity.digestFiles([
            { path: "SKILL.md", bytes: skillBody },
            { path: "references/guide.md", bytes: helperRef },
          ])
          const item = decodeItem({
            id: "helper",
            type: "skill",
            name: "Helper",
            description: "Catalog description",
            version: "1.0.0",
            source: { type: "local", path: sourceDir },
            integrity,
            files: ["SKILL.md", "references/guide.md"],
          })

          return yield* Effect.gen(function* () {
            const config = yield* Config.Service
            const plugins = yield* Plugin.Service
            const skills = yield* Skill.Service
            const market = yield* Marketplace.Service
            const host = yield* PluginHost.make(plugins, "test")
            yield* ConfigSkillPlugin.Plugin.effect(host)

            // Wait for initial config watch readiness.
            yield* Effect.promise(() =>
              Bun.write(
                path.join(projectDir, "opencode.json"),
                JSON.stringify({ shell: "ready", experimental: { project_overlay: true, marketplace: true } }),
              ),
            )
            yield* waitUntil(
              config.entries().pipe(Effect.map((entries) => Config.latest(entries, "shell") === "ready")),
            ).pipe(Effect.mapError((e) => new Error(`config ready timeout: ${e.message}`)))
            expect(yield* skills.list()).toEqual([])

            const preview = yield* market.preview(item, "project")
            expect(preview.name).toBe("Helper")
            expect(preview.description).toBe("Frontmatter helper")
            expect(preview.files).toEqual(["SKILL.md", "references/guide.md"])
            expect(preview.target).toBe(
              AbsolutePath.make(path.join(tmp.path, "global", "project", "proj-market", "skills", "helper")),
            )

            // Install without calling any reload API; watcher discovers it from overlay.
            yield* market.install(item, { scope: "project" })
            yield* waitUntil(skills.list().pipe(Effect.map((list) => list.some((s) => s.id === "helper")))).pipe(
              Effect.mapError((e) => new Error(`skill install watch timeout: ${e.message}`)),
            )
            const installed = (yield* skills.list()).find((s) => s.id === "helper")
            expect(installed?.description).toBe("Frontmatter helper")
            expect(installed?.path).toBe(
              AbsolutePath.make(path.join(tmp.path, "global", "project", "proj-market", "skills", "helper", "SKILL.md")),
            )

            // Reinstalling same version is idempotent.
            yield* market.install(item, { scope: "project" })
            expect((yield* skills.list()).some((s) => s.id === "helper")).toBe(true)

            // Removing deletes the overlay directory and watcher removes it from Skill.Service.
            yield* market.remove(item.id, "project")
            yield* waitUntil(skills.list().pipe(Effect.map((list) => !list.some((s) => s.id === "helper")))).pipe(
              Effect.mapError((e) => new Error(`skill remove watch timeout: ${e.message}`)),
            )
            const exists = yield* Effect.promise(() =>
              fs.stat(preview.target).then(
                () => true,
                () => false,
              ),
            )
            expect(exists).toBe(false)
          }).pipe(Effect.provide(liveOverlayEnv(tmp.path, projectDir)))
        }),
      ),
    ),
  )

  it.live("rejects digest mismatch with no partial directory, enforces version conflict, and rejects npm or missing manifest", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const projectDir = path.join(tmp.path, "project")
          const sourceDir = path.join(tmp.path, "skill-src")
          const skillBodyV1 = "---\nname: guard\ndescription: V1\n---\nBody V1"
          const skillBodyV2 = "---\nname: guard\ndescription: V2\n---\nBody V2"
          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "home"), { recursive: true })
            await fs.mkdir(path.join(tmp.path, "global", "project", "proj-market"), { recursive: true })
            await fs.mkdir(projectDir, { recursive: true })
            await Bun.write(
              path.join(projectDir, "opencode.json"),
              JSON.stringify(decodeInfo({ experimental: { project_overlay: true, marketplace: true } })),
            )
            await Bun.write(path.join(sourceDir, "guard.md"), skillBodyV1)
          })

          const badItem = decodeItem({
            id: "guard",
            type: "skill",
            name: "Guard",
            description: "Bad digest",
            version: "1.0.0",
            source: { type: "local", path: sourceDir },
            integrity: MarketplaceIntegrity.digest("wrong"),
            files: ["guard.md"],
          })
          const goodV1 = decodeItem({
            id: "guard",
            type: "bundle",
            name: "Guard",
            description: "Bundle V1",
            version: "1.0.0",
            source: { type: "local", path: sourceDir },
            integrity: MarketplaceIntegrity.digestFiles([{ path: "guard.md", bytes: skillBodyV1 }]),
            files: ["guard.md"],
          })
          const goodV2 = decodeItem({
            id: "guard",
            type: "bundle",
            name: "Guard",
            description: "Bundle V2",
            version: "2.0.0",
            source: { type: "local", path: sourceDir },
            integrity: MarketplaceIntegrity.digestFiles([{ path: "guard.md", bytes: skillBodyV2 }]),
            files: ["guard.md"],
          })
          const npmItem = decodeItem({
            id: "npm-skill",
            type: "skill",
            name: "Npm Skill",
            description: "Unsupported",
            version: "1.0.0",
            source: { type: "npm", package: "@example/skill" },
            integrity: MarketplaceIntegrity.digest("x"),
            files: ["SKILL.md"],
          })
          const noManifestItem = {
            ...goodV1,
            files: ["README.md"],
          } as MarketplaceSchema.Item

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            const skillsDir = path.join(tmp.path, "global", "project", "proj-market", "skills")

            // Digest mismatch leaves no directory behind.
            const badExit = yield* Effect.exit(market.install(badItem, { scope: "project" }))
            expect(Exit.isFailure(badExit)).toBe(true)
            const entriesAfterFail = yield* Effect.promise(() =>
              fs.readdir(skillsDir).catch(() => [] as string[]),
            )
            expect(entriesAfterFail).toEqual([])

            // Reject npm and missing manifest.
            expect(Exit.isFailure(yield* Effect.exit(market.install(npmItem, { scope: "project" })))).toBe(true)
            expect(
              Exit.isFailure(yield* Effect.exit(MarketplaceSkill.installer.install({ item: noManifestItem, scope: "project" }))),
            ).toBe(true)

            // Install v1, reject v2 without update, allow v2 with update: true.
            yield* market.install(goodV1, { scope: "project" })
            expect(Exit.isFailure(yield* Effect.exit(market.install(goodV2, { scope: "project" })))).toBe(true)

            yield* Effect.promise(() => Bun.write(path.join(sourceDir, "guard.md"), skillBodyV2))
            yield* market.install(goodV2, { scope: "project", update: true })
            const content = yield* Effect.promise(() => Bun.file(path.join(skillsDir, "guard", "guard.md")).text())
            expect(content).toBe(skillBodyV2)
          }).pipe(Effect.provide(liveOverlayEnv(tmp.path, projectDir)))
        }),
      ),
    ),
  )

  it.live("fetches skill files from http and git sources", () =>
    Effect.acquireDisposable(Effect.promise(() => tmpdir())).pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          const projectDir = path.join(tmp.path, "project")
          const gitRepoDir = path.join(tmp.path, "git-skill")
          const httpBody = "---\nname: http-skill\ndescription: From HTTP\n---\nHTTP body"
          const gitBody = "---\nname: git-skill\ndescription: From Git\n---\nGit body"

          yield* Effect.promise(async () => {
            await fs.mkdir(path.join(tmp.path, "home"), { recursive: true })
            await fs.mkdir(path.join(tmp.path, "global", "project", "proj-market"), { recursive: true })
            await fs.mkdir(projectDir, { recursive: true })
            await Bun.write(
              path.join(projectDir, "opencode.json"),
              JSON.stringify(decodeInfo({ experimental: { project_overlay: true, marketplace: true } })),
            )
            await initRepo(gitRepoDir)
            await Bun.write(path.join(gitRepoDir, "SKILL.md"), gitBody)
            await Bun.spawn(["git", "add", "SKILL.md"], { cwd: gitRepoDir }).exited
            await Bun.spawn(["git", "commit", "-m", "add skill"], { cwd: gitRepoDir }).exited
          })

          const server = Bun.serve({
            port: 0,
            fetch(req) {
              const url = new URL(req.url)
              if (url.pathname === "/SKILL.md") return new Response(httpBody)
              return new Response("Not found", { status: 404 })
            },
          })

          const httpItem = decodeItem({
            id: "http-skill",
            type: "skill",
            name: "HTTP Skill",
            description: "Catalog HTTP",
            version: "1.0.0",
            source: { type: "http", base: `http://127.0.0.1:${server.port}/` },
            integrity: MarketplaceIntegrity.digestFiles([{ path: "SKILL.md", bytes: httpBody }]),
            files: ["SKILL.md"],
          })
          const gitItem = decodeItem({
            id: "git-skill",
            type: "skill",
            name: "Git Skill",
            description: "Catalog Git",
            version: "1.0.0",
            source: { type: "git", repository: gitRepoDir },
            integrity: MarketplaceIntegrity.digestFiles([{ path: "SKILL.md", bytes: gitBody }]),
            files: ["SKILL.md"],
          })

          return yield* Effect.gen(function* () {
            const market = yield* Marketplace.Service
            yield* market.install(httpItem, { scope: "project" })
            yield* market.install(gitItem, { scope: "project" })

            const skillsDir = path.join(tmp.path, "global", "project", "proj-market", "skills")
            expect(yield* Effect.promise(() => Bun.file(path.join(skillsDir, "http-skill", "SKILL.md")).text())).toBe(
              httpBody,
            )
            expect(yield* Effect.promise(() => Bun.file(path.join(skillsDir, "git-skill", "SKILL.md")).text())).toBe(
              gitBody,
            )
          }).pipe(
            Effect.ensuring(Effect.sync(() => server.stop(true))),
            Effect.provide(liveOverlayEnv(tmp.path, projectDir)),
          )
        }),
      ),
    ),
  )
})
