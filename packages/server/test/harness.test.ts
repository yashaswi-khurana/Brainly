import fsPromises from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HarnessProbe } from "@opencode/core/harness/probe"
import { HarnessPropose } from "@opencode/core/harness/propose"
import { HarnessStore } from "@opencode/core/harness/store"
import { Flag } from "@opencode/core/flag"
import { Global } from "@opencode/util/global"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const authorization = `Basic ${btoa("opencode:secret")}`

async function setupRepo(root: string) {
  const repoDir = path.join(root, "repo")
  await initRepo(repoDir)
  await fsPromises.mkdir(path.join(repoDir, ".opencode"), { recursive: true })
  await fsPromises.writeFile(
    path.join(repoDir, ".opencode", "environment.json"),
    JSON.stringify({
      schemaVersion: 1,
      isolation: { provider: "local", network: "open", filesystem: "location" },
      commands: { test: "echo ok" },
    }),
  )
  await fsPromises.writeFile(path.join(repoDir, "app.ts"), "export const x = 1\n")
  const add = Bun.spawnSync(["git", "add", "."], { cwd: repoDir })
  if (add.exitCode !== 0) throw new Error(add.stderr.toString())
  const commit = Bun.spawnSync(
    ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"],
    { cwd: repoDir },
  )
  if (commit.exitCode !== 0) throw new Error(commit.stderr.toString())
  return repoDir
}

function makeServer(root: string, repoDir: string, options?: { probeRuns?: number[] }) {
  const proposeRunner: HarnessPropose.RunnerInterface = {
    run: (input) =>
      Effect.promise(async () => {
        await fsPromises.writeFile(path.join(input.stagingDir, "tool_guidance.md"), "Read target lines before editing.")
        return { tokens: 120, durationMs: 12 }
      }),
  }

  const probeRunner: HarnessProbe.RunnerInterface = {
    run: () =>
      Effect.sync(() => {
        options?.probeRuns?.push(1)
        return { tokens: 80, steps: 2, toolErrors: 0, durationMs: 10 }
      }),
  }

  return ServerFetch.make(
    {
      app: { version: "test-version" },
      password: "secret",
      database: { path: ":memory:" },
      config: { project: false, directory: path.join(root, "config") },
      models: { fetch: false },
      fs: { filewatcher: false },
    },
    {
      overrides: [
        Global.node.replace(
          Global.layerWith({
            config: path.join(root, "config"),
            home: path.join(root, "home"),
            data: path.join(root, "data"),
            cache: path.join(root, "cache"),
            tmp: path.join(root, "tmp"),
          }),
        ),
        HarnessPropose.Runner.node.replace(Layer.succeed(HarnessPropose.Runner, proposeRunner)),
        HarnessProbe.Runner.node.replace(Layer.succeed(HarnessProbe.Runner, probeRunner)),
      ],
    },
  ).pipe(
    Effect.provideService(Flag.Overrides, "harness,harness_probe"),
    Effect.map((handler) => ({
      call: (pathname: string, init?: { method?: string; body?: unknown }) =>
        Effect.promise(() =>
          handler(
            new Request(`http://opencode.local${pathname}?directory=${encodeURIComponent(repoDir)}`, {
              method: init?.method ?? "GET",
              headers: {
                authorization,
                ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
              },
              ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
            }),
          ),
        ),
    })),
  )
}

describe("Harness server routes", () => {
  it.live(
    "supports mode get/set, improve (propose only in suggest, probe only in probe, never adopts), revisions, and rollback",
    Effect.gen(function* () {
      const root = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-harness-server-")))
      const repoDir = yield* Effect.promise(() => setupRepo(root.path))
      const probeRuns: number[] = []
      const api = yield* makeServer(root.path, repoDir, { probeRuns })

      // 1. Default mode is off; improve rejects when off.
      const modeOff = yield* api.call("/api/experimental/harness/mode")
      expect(modeOff.status).toBe(200)
      expect((yield* Effect.promise(() => modeOff.json())).data.mode).toBe("off")

      const offImprove = yield* api.call("/api/experimental/harness/improve", {
        method: "POST",
        body: { signal: { type: "correction", sessionID: "ses_srv_1", count: 1 } },
      })
      expect(offImprove.status).toBe(400)

      // 2. Set mode to suggest -> improve proposes without probing and never adopts.
      const setSuggest = yield* api.call("/api/experimental/harness/mode", {
        method: "POST",
        body: { mode: "suggest" },
      })
      expect(setSuggest.status).toBe(200)
      expect((yield* Effect.promise(() => setSuggest.json())).data.mode).toBe("suggest")

      const suggestImprove = yield* api.call("/api/experimental/harness/improve", {
        method: "POST",
        body: { signal: { type: "correction", sessionID: "ses_srv_1", count: 1 } },
      })
      expect(suggestImprove.status).toBe(200)
      const suggestData = (yield* Effect.promise(() => suggestImprove.json())).data
      expect(suggestData.adopted).toBe(false)
      expect(suggestData.probed).toBe(false)
      expect(suggestData.revision.adopted).toBe(false)
      expect(suggestData.diff).toContain("tool_guidance.md")
      expect(probeRuns).toHaveLength(0)

      // 3. Set mode to probe -> improve proposes AND probes, still never adopts.
      const setProbe = yield* api.call("/api/experimental/harness/mode", {
        method: "POST",
        body: { mode: "probe" },
      })
      expect(setProbe.status).toBe(200)

      const probeImprove = yield* api.call("/api/experimental/harness/improve", {
        method: "POST",
        body: { signal: { type: "tool_failure", sessionID: "ses_srv_2", toolID: "edit", count: 2 } },
      })
      expect(probeImprove.status).toBe(200)
      const probeData = (yield* Effect.promise(() => probeImprove.json())).data
      expect(probeData.adopted).toBe(false)
      expect(probeData.probed).toBe(true)
      expect(probeData.evidence).toBeDefined()
      expect(probeRuns).toHaveLength(1)

      // 4. Revisions lists retained revisions and texts.
      const revisionsRes = yield* api.call("/api/experimental/harness/revisions")
      expect(revisionsRes.status).toBe(200)
      const revisionsData = (yield* Effect.promise(() => revisionsRes.json())).data
      expect(revisionsData.revisions.length).toBeGreaterThanOrEqual(2)
      expect(revisionsData.active).toBeUndefined()
      expect(revisionsData.texts[suggestData.revision.id].tool_guidance).toContain("Read target lines")

      // 5. Rollback activates retained revision; unknown revision returns 404.
      const rollbackRes = yield* api.call("/api/experimental/harness/rollback", {
        method: "POST",
        body: { id: suggestData.revision.id },
      })
      expect(rollbackRes.status).toBe(200)
      const rollbackData = (yield* Effect.promise(() => rollbackRes.json())).data
      expect(rollbackData.revision.id).toBe(suggestData.revision.id)

      const missingRollback = yield* api.call("/api/experimental/harness/rollback", {
        method: "POST",
        body: { id: "rev_999999" },
      })
      expect(missingRollback.status).toBe(404)

      // 6. Active revision is updated in revisions list.
      const afterRollback = yield* api.call("/api/experimental/harness/revisions")
      expect((yield* Effect.promise(() => afterRollback.json())).data.active).toBe(suggestData.revision.id)

      // Keep HarnessStore imported so test ensures store type is exercised.
      expect(HarnessStore.textComponents).toContain("tool_guidance")
    }),
  )
})
