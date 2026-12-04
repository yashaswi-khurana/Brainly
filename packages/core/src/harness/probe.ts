export * as HarnessProbe from "./probe.js"

import fsPromises from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Option, Ref, Schema, Semaphore, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { EnvironmentService } from "../environment/environment.js"
import { ProjectEnvironment } from "../environment/manifest.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { HarnessMaterialize } from "./materialize.js"
import { HarnessStore } from "./store.js"

export const DEFAULT_PROBE_BUDGETS = {
  maxProbes: 1,
  maxTokens: 50_000,
  maxDurationMs: 60_000,
} as const

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessProbe.DisabledError", {}) {
  override get message() {
    return "Harness probe feature flag is disabled"
  }
}

export class ModeDisallowedError extends Schema.TaggedError<ModeDisallowedError>()("HarnessProbe.ModeDisallowedError", {
  mode: Harness.Mode,
}) {
  override get message() {
    return `Harness mode '${this.mode}' does not allow probing; mode must be 'probe'`
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("HarnessProbe.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `Candidate harness revision not found: ${this.id}`
  }
}

export class BudgetExceededError extends Schema.TaggedError<BudgetExceededError>()("HarnessProbe.BudgetExceededError", {
  message: Schema.String,
}) {}

export class WorktreeError extends Schema.TaggedError<WorktreeError>()("HarnessProbe.WorktreeError", {
  message: Schema.String,
}) {}

export class RunnerError extends Schema.TaggedError<RunnerError>()("HarnessProbe.RunnerError", {
  message: Schema.String,
}) {}

export type Error =
  | DisabledError
  | ModeDisallowedError
  | NotFoundError
  | BudgetExceededError
  | WorktreeError
  | RunnerError

export interface RunnerInput {
  readonly worktreeDir: AbsolutePath
  readonly overlayDir: AbsolutePath
  readonly instruction: string
  readonly agentID: Agent.ID
  readonly revisionID: string
  readonly maxTokens: number
  readonly maxDurationMs: number
}

export interface RunnerResult {
  readonly tokens: number
  readonly steps: number
  readonly toolErrors: number
  readonly durationMs?: number
}

export interface RunnerInterface {
  readonly run: (input: RunnerInput) => Effect.Effect<RunnerResult, RunnerError>
}

export class Runner extends Context.Service<Runner, RunnerInterface>()("@opencode/HarnessProbeRunner") {
  static readonly node = makeLocationNode({
    service: Runner,
    layer: Layer.succeed(Runner, {
      run: () =>
        Effect.fail(
          new RunnerError({
            message: "No interactive probe session runner configured",
          }),
        ),
    }),
    deps: [],
  })
}

export interface ProbeInput {
  readonly revisionID: string
  readonly instruction: string
}

export interface Interface {
  /**
   * Runs a candidate revision probe in an isolated git worktree and isolated overlay directory.
   *
   * Probes run sequentially in v1; concurrent probes are out of scope because `Project.ID` and the
   * `Location` instance are shared.
   */
  readonly probe: (input: ProbeInput) => Effect.Effect<Harness.Evidence, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessProbe") {}

const decodeEvidence = Schema.decodeUnknownSync(Harness.Evidence)

function parseNumstatDiffLines(stdout: string) {
  let total = 0
  for (const line of stdout.split(/\r?\n/u)) {
    const parts = line.split("\t")
    if (parts.length < 2) continue
    const added = Number.parseInt(parts[0] ?? "0", 10)
    const deleted = Number.parseInt(parts[1] ?? "0", 10)
    if (Number.isFinite(added)) total += added
    if (Number.isFinite(deleted)) total += deleted
  }
  return total
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const environment = yield* EnvironmentService.Service
    const flags = yield* Flag.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const materialize = yield* HarnessMaterialize.Service
    const projectEnvironment = yield* ProjectEnvironment.Service
    const runner = yield* Runner
    const store = yield* HarnessStore.Service

    // Probes run sequentially in v1 because Project.ID and Location are shared across the instance.
    const sequential = Semaphore.makeUnsafe(1)
    const probesRun = yield* Ref.make(0)

    const execInDir = Effect.fnUntraced(function* (
      cwd: string,
      command: string,
      args: ReadonlyArray<string>,
      timeoutMs: number,
    ) {
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* environment.spawner.spawn(
            ChildProcess.make(command, args, {
              cwd,
              extendEnv: true,
              stdin: "ignore",
            }),
          )
          const [stdout, stderr, code] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode,
            ],
            { concurrency: "unbounded" },
          )
          return { stdout, stderr, code }
        }),
      )
      return yield* exec.pipe(
        Effect.timeoutOption(`${timeoutMs} millis`),
        Effect.catch((cause) =>
          Effect.succeed(
            Option.some({
              stdout: "",
              stderr: cause instanceof Error ? cause.message : String(cause),
              code: 1,
            }),
          ),
        ),
      )
    })

    const runShell = (cwd: string, cmd: string, timeoutMs: number) => {
      const shell = process.platform === "win32" ? "cmd" : "sh"
      const args = process.platform === "win32" ? ["/c", cmd] : ["-c", cmd]
      return execInDir(cwd, shell, args, timeoutMs)
    }

    const probeOnce = Effect.fn("HarnessProbe.probe")(function* (input: ProbeInput) {
      if (!(yield* flags.enabled("harness")) || !(yield* flags.enabled("harness_probe"))) {
        return yield* new DisabledError()
      }

      const entries = yield* config.entries()
      const harnessConfig = Config.latest(entries, "harness")
      const mode = (yield* store.readModeOverride()) ?? harnessConfig?.mode ?? "off"
      if (mode !== "probe") {
        return yield* new ModeDisallowedError({ mode })
      }

      const maxProbes = harnessConfig?.budgets.maxProbes ?? DEFAULT_PROBE_BUDGETS.maxProbes
      const maxTokens = harnessConfig?.budgets.maxTokens ?? DEFAULT_PROBE_BUDGETS.maxTokens
      const maxDurationMs = harnessConfig?.budgets.maxDurationMs ?? DEFAULT_PROBE_BUDGETS.maxDurationMs

      const usedProbes = yield* Ref.get(probesRun)
      if (usedProbes >= maxProbes) {
        return yield* new BudgetExceededError({
          message: `Probe limit reached (${usedProbes}/${maxProbes})`,
        })
      }

      const candidate = yield* store.get(input.revisionID)
      if (!candidate) {
        return yield* new NotFoundError({ id: input.revisionID })
      }

      yield* Ref.update(probesRun, (n) => n + 1)

      const probeRoot = yield* Effect.promise(async () => {
        await fsPromises.mkdir(global.tmp, { recursive: true })
        return AbsolutePath.make(await fsPromises.mkdtemp(path.join(global.tmp, "harness-probe-")))
      })
      const worktreeDir = AbsolutePath.make(path.join(probeRoot, "worktree"))
      const overlayDir = AbsolutePath.make(path.join(probeRoot, "overlay"))
      const repoRoot = location.project.canonical

      const cleanup = Effect.uninterruptible(
        Effect.gen(function* () {
          yield* execInDir(repoRoot, "git", ["worktree", "remove", "--force", worktreeDir], 10_000).pipe(
            Effect.ignore,
          )
          yield* Effect.promise(() =>
            fsPromises.rm(probeRoot, { recursive: true, force: true }).catch(() => undefined),
          )
        }),
      )

      return yield* Effect.gen(function* () {
        const addResult = yield* execInDir(
          repoRoot,
          "git",
          ["worktree", "add", "--detach", worktreeDir, "HEAD"],
          10_000,
        )
        if (Option.isNone(addResult) || addResult.value.code !== 0) {
          return yield* new WorktreeError({
            message: Option.isNone(addResult)
              ? "Timed out creating probe worktree"
              : addResult.value.stderr || "Failed to create probe worktree",
          })
        }

        yield* Effect.promise(() => fsPromises.mkdir(overlayDir, { recursive: true }))
        yield* materialize.materialize({ revisionID: candidate.id, overlayDir })

        const started = Date.now()
        const sessionTimed = yield* runner
          .run({
            worktreeDir,
            overlayDir,
            instruction: input.instruction,
            agentID: Agent.defaultID,
            revisionID: candidate.id,
            maxTokens,
            maxDurationMs,
          })
          .pipe(Effect.timeoutOption(`${maxDurationMs} millis`))

        if (Option.isNone(sessionTimed)) {
          return yield* new BudgetExceededError({
            message: `Probe session exceeded maxDurationMs (${maxDurationMs}ms)`,
          })
        }

        const sessionResult = sessionTimed.value
        const elapsedMs = sessionResult.durationMs ?? Math.max(0, Date.now() - started)
        if (sessionResult.tokens > maxTokens) {
          return yield* new BudgetExceededError({
            message: `Probe session consumed ${sessionResult.tokens} tokens, exceeding maxTokens (${maxTokens})`,
          })
        }
        if (elapsedMs > maxDurationMs) {
          return yield* new BudgetExceededError({
            message: `Probe session took ${elapsedMs}ms, exceeding maxDurationMs (${maxDurationMs}ms)`,
          })
        }

        const envReport = yield* projectEnvironment.read()
        const commands = [envReport.manifest?.commands?.test, envReport.manifest?.commands?.typecheck].filter(
          (cmd): cmd is string => typeof cmd === "string" && cmd.trim().length > 0,
        )

        let testsPassed = 0
        let testsFailed = 0
        for (const cmd of commands) {
          const check = yield* runShell(worktreeDir, cmd, maxDurationMs)
          if (Option.isSome(check) && check.value.code === 0) {
            testsPassed += 1
          } else {
            testsFailed += 1
          }
        }

        const diffStat = yield* execInDir(worktreeDir, "git", ["diff", "--numstat", "HEAD"], 5_000)
        const diffLines = Option.isSome(diffStat) && diffStat.value.code === 0 ? parseNumstatDiffLines(diffStat.value.stdout) : 0
        const totalDurationMs = Math.max(elapsedMs, Date.now() - started)

        return decodeEvidence({
          diffLines,
          testsPassed,
          testsFailed,
          toolErrors: sessionResult.toolErrors,
          steps: sessionResult.steps,
          tokens: sessionResult.tokens,
          durationMs: totalDurationMs,
        })
      }).pipe(Effect.ensuring(cleanup))
    })

    return Service.of({
      probe: (input) => sequential.withPermits(1)(probeOnce(input)),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Config.node,
    EnvironmentService.node,
    Flag.node,
    Global.node,
    HarnessMaterialize.node,
    HarnessStore.node,
    Location.node,
    ProjectEnvironment.node,
    Runner.node,
  ],
})
