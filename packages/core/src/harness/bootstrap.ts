export * as HarnessBootstrap from "./bootstrap.js"

import fsPromises from "node:fs/promises"
import path from "node:path"
import { createTwoFilesPatch } from "diff"
import { Context, Effect, Layer, Option, Ref, Schema, Stream } from "effect"
import { ChildProcess } from "effect/process"
import { ProjectEnvironment as EnvironmentSchema } from "@opencode/schema/environment"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Agent } from "../agent.js"
import { EnvironmentService } from "../environment/environment.js"
import { ProjectEnvironment } from "../environment/manifest.js"
import { Flag } from "../flag.js"
import { Form } from "../form.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { HarnessMaterialize } from "./materialize.js"
import { HarnessStore, textComponents, type TextComponent } from "./store.js"

const COMMAND_KEYS = ["install", "build", "test", "lint", "typecheck"] as const
const OVERLAY_DIRS = ["skills", "sub_agents", "scripts", "plugin"] as const
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 2_000

const decodeManifest = Schema.decodeUnknownSync(EnvironmentSchema.Manifest)
const encodeManifest = Schema.encodeSync(EnvironmentSchema.Manifest)
const decodeRevision = Schema.decodeUnknownSync(Harness.Revision)

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessBootstrap.DisabledError", {}) {
  override get message() {
    return "Harness feature flag is disabled"
  }
}

export class RunnerError extends Schema.TaggedError<RunnerError>()("HarnessBootstrap.RunnerError", {
  message: Schema.String,
}) {}

export class ValidationError extends Schema.TaggedError<ValidationError>()("HarnessBootstrap.ValidationError", {
  message: Schema.String,
}) {}

export interface RunnerInput {
  readonly agentID: Agent.ID
  readonly prompt: string
  readonly stagingDir: AbsolutePath
  readonly directory: AbsolutePath
}

export interface RunnerInterface {
  readonly run: (input: RunnerInput) => Effect.Effect<void, RunnerError>
}

export class Runner extends Context.Service<Runner, RunnerInterface>()("@opencode/HarnessBootstrapRunner") {
  static readonly node = makeLocationNode({
    service: Runner,
    layer: Layer.succeed(Runner, {
      run: (input) =>
        Effect.fail(
          new RunnerError({
            message: `No interactive model runner configured for ${input.agentID}`,
          }),
        ),
    }),
    deps: [],
  })
}

export interface BootstrapInput {
  readonly force?: boolean
  readonly timeoutMs?: number
}

export interface Interface {
  readonly status: () => Effect.Effect<Harness.BootstrapReport>
  readonly bootstrap: (
    input?: BootstrapInput,
  ) => Effect.Effect<Harness.BootstrapReport, DisabledError | RunnerError | ValidationError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessBootstrap") {}

export function seedPrompt(report: ProjectEnvironment.Report, stagingDir: string, repoDir: string) {
  const lines = [
    `Bootstrap the project environment and initial harness revision 0 for ${repoDir}.`,
    `Write all generated files strictly inside the staging directory: ${stagingDir}`,
    "",
    "Deterministic environment observations:",
    `- packageManager: ${report.observed.packageManager ?? "unknown"}`,
    `- lockfile: ${report.observed.lockfile ?? "none"}`,
    `- tools: ${JSON.stringify(report.observed.tools)}`,
    `- git: ${JSON.stringify(report.observed.git ?? null)}`,
  ]
  if (report.manifestError) lines.push(`- existing manifest error: ${report.manifestError}`)
  if (report.drift.length > 0) lines.push(`- drift: ${JSON.stringify(report.drift)}`)
  lines.push(
    "",
    "Expected staged outputs:",
    `- ${path.join(stagingDir, "environment.json")} (ProjectEnvironment.Manifest)`,
    `- Optional text components: system_prompt.md, guardrails.md, memory.md, tool_guidance.md`,
    `- Optional overlay files under skills/, sub_agents/, scripts/, plugin/`,
  )
  return lines.join("\n")
}

async function readOptionalFile(filepath: string): Promise<string | undefined> {
  try {
    return await fsPromises.readFile(filepath, "utf8")
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

async function collectStagedOverlayFiles(stagingDir: string) {
  const files: Record<string, string> = {}
  const walk = async (dir: string, relPrefix: string) => {
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fsPromises.readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = path.posix.join(relPrefix, entry.name)
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        files[rel] = await fsPromises.readFile(full, "utf8")
      }
    }
  }
  for (const dir of OVERLAY_DIRS) {
    await walk(path.join(stagingDir, dir), dir)
  }
  return files
}

async function readStagedArtifacts(stagingDir: string) {
  const manifestRaw =
    (await readOptionalFile(path.join(stagingDir, "environment.json"))) ??
    (await readOptionalFile(path.join(stagingDir, ".opencode", "environment.json")))
  if (manifestRaw === undefined) {
    throw new ValidationError({ message: "Staged environment.json is missing" })
  }

  let manifest: EnvironmentSchema.Manifest
  try {
    manifest = decodeManifest(JSON.parse(manifestRaw))
  } catch (error) {
    throw new ValidationError({
      message: `Invalid staged environment.json: ${error instanceof Error ? error.message : String(error)}`,
    })
  }

  const text: Partial<Record<TextComponent, string>> = {}
  for (const component of textComponents) {
    const content = await readOptionalFile(path.join(stagingDir, `${component}.md`))
    if (content !== undefined && content.length > 0) text[component] = content
  }

  const files = await collectStagedOverlayFiles(stagingDir)

  const revisionRaw = await readOptionalFile(path.join(stagingDir, "revision.json"))
  let components: Harness.ComponentVersions = {
    ...(text.system_prompt ? { system_prompt: 1 } : {}),
    ...(text.guardrails ? { guardrails: 1 } : {}),
    ...(text.memory ? { memory: 1 } : {}),
    ...(text.tool_guidance ? { tool_guidance: 1 } : {}),
    ...(Object.keys(files).some((f) => f.startsWith("skills/")) ? { skills: 1 } : {}),
    ...(Object.keys(files).some((f) => f.startsWith("sub_agents/")) ? { sub_agents: 1 } : {}),
    ...(Object.keys(files).some((f) => f.startsWith("scripts/")) ? { scripts: 1 } : {}),
    ...(Object.keys(files).some((f) => f.startsWith("plugin/")) ? { plugins: 1 } : {}),
  }
  if (revisionRaw !== undefined) {
    try {
      const parsed = decodeRevision({
        id: "rev_000000",
        createdAt: 0,
        adopted: false,
        ...JSON.parse(revisionRaw),
      })
      components = parsed.components
    } catch (error) {
      throw new ValidationError({
        message: `Invalid staged revision.json: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  return { manifest, text, files, components }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const environment = yield* EnvironmentService.Service
    const flags = yield* Flag.Service
    const form = yield* Form.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const materialize = yield* HarnessMaterialize.Service
    const projectEnvironment = yield* ProjectEnvironment.Service
    const runner = yield* Runner
    const store = yield* HarnessStore.Service
    const state = yield* Ref.make<Harness.BootstrapReport>({ status: "uninitialized" })

    const setState = (report: Harness.BootstrapReport) => Ref.set(state, report).pipe(Effect.as(report))

    const runCommand = Effect.fnUntraced(function* (command: string, timeoutMs: number) {
      const started = Date.now()
      const shell = process.platform === "win32" ? "cmd" : "sh"
      const args = process.platform === "win32" ? ["/c", command] : ["-c", command]
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* environment.spawner.spawn(
            ChildProcess.make(shell, args, {
              cwd: location.directory,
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
          const combined = [stdout, stderr].filter((part) => part.length > 0).join("\n").trim()
          return {
            ok: code === 0,
            output: combined.length > MAX_OUTPUT_CHARS ? combined.slice(-MAX_OUTPUT_CHARS) : combined,
          }
        }),
      )

      const result = yield* exec.pipe(
        Effect.timeoutOption(`${timeoutMs} millis`),
        Effect.catch((cause) =>
          Effect.succeed(
            Option.some({
              ok: false,
              output: cause instanceof Error ? cause.message : String(cause),
            }),
          ),
        ),
      )

      const durationMs = Math.max(0, Date.now() - started)
      if (Option.isNone(result)) {
        return new EnvironmentSchema.BootstrapCheck({
          command,
          ok: false,
          durationMs,
          output: `Command timed out after ${timeoutMs}ms`,
        })
      }
      return new EnvironmentSchema.BootstrapCheck({
        command,
        ok: result.value.ok,
        durationMs,
        ...(result.value.output.length > 0 ? { output: result.value.output } : {}),
      })
    })

    const status = Effect.fn("HarnessBootstrap.status")(function* () {
      if (!(yield* flags.enabled("harness"))) return new Harness.BootstrapReport({ status: "uninitialized" })
      const current = yield* Ref.get(state)
      if (current.status !== "uninitialized") return current
      const report = yield* projectEnvironment.read()
      const active = yield* store.active()
      if (report.manifest !== undefined && active !== undefined) {
        return new Harness.BootstrapReport({ status: "verified", revisionID: active.id })
      }
      return current
    })

    const bootstrap = Effect.fn("HarnessBootstrap.bootstrap")(function* (input?: BootstrapInput) {
      if (!(yield* flags.enabled("harness"))) return yield* new DisabledError()
      const current = yield* status()
      if (!input?.force && (current.status === "verified" || current.status === "running" || current.status === "awaiting_approval")) {
        return current
      }

      yield* setState(new Harness.BootstrapReport({ status: "running" }))

      const stagingDir = yield* Effect.promise(async () => {
        await fsPromises.mkdir(global.tmp, { recursive: true })
        return AbsolutePath.make(await fsPromises.mkdtemp(path.join(global.tmp, "harness-bootstrap-")))
      })

      const cleanupStaging = Effect.promise(() =>
        fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined),
      )

      return yield* Effect.gen(function* () {
        const agent = yield* agents.get(Agent.ID.make("environment-engineer"))
        const agentID = agent?.id ?? Agent.ID.make("environment-engineer")
        const report = yield* projectEnvironment.read()
        const prompt = seedPrompt(report, stagingDir, location.directory)

        yield* runner.run({
          agentID,
          prompt,
          stagingDir,
          directory: location.directory,
        })

        const staged = yield* Effect.tryPromise({
          try: () => readStagedArtifacts(stagingDir),
          catch: (error) =>
            error instanceof ValidationError
              ? error
              : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
        })

        const timeoutMs = input?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
        const commands = COMMAND_KEYS.flatMap((key) => {
          const cmd = staged.manifest.commands?.[key]
          return cmd ? [cmd] : []
        })

        const checks: EnvironmentSchema.BootstrapCheck[] = []
        for (const cmd of commands) {
          const check = yield* runCommand(cmd, timeoutMs)
          checks.push(check)
          if (!check.ok) {
            return yield* setState(
              new Harness.BootstrapReport({
                status: "failed",
                checks,
                error: `Bootstrap check failed: ${cmd}`,
              }),
            )
          }
        }

        const verifiedManifest = decodeManifest({
          ...encodeManifest(staged.manifest),
          bootstrap: {
            verifiedAt: Date.now(),
            checks,
          },
        })
        const manifestJson = JSON.stringify(encodeManifest(verifiedManifest), null, 2) + "\n"
        const manifestTarget = path.join(location.directory, ".opencode", "environment.json")
        const existingManifest = (yield* Effect.promise(() => readOptionalFile(manifestTarget))) ?? ""

        const diffParts = [
          createTwoFilesPatch(
            ".opencode/environment.json",
            ".opencode/environment.json",
            existingManifest,
            manifestJson,
          ),
        ]
        for (const [component, content] of Object.entries(staged.text)) {
          diffParts.push(createTwoFilesPatch(`harness/${component}.md`, `harness/${component}.md`, "", content))
        }
        for (const [rel, content] of Object.entries(staged.files)) {
          diffParts.push(createTwoFilesPatch(`harness/${rel}`, `harness/${rel}`, "", content))
        }
        const diff = diffParts.join("\n")

        yield* setState(new Harness.BootstrapReport({ status: "awaiting_approval", diff, checks }))

        const answer = yield* form
          .ask({
            sessionID: "global",
            title: "Approve environment bootstrap",
            fields: [
              {
                key: "approve",
                type: "boolean",
                title: "Apply environment manifest and harness revision 0?",
                description: diff,
                required: true,
              },
            ],
          })
          .pipe(Effect.orDie)

        if (answer.status !== "answered" || answer.answer.approve !== true) {
          return yield* setState(new Harness.BootstrapReport({ status: "uninitialized", diff, checks }))
        }

        yield* Effect.promise(() => HarnessStore.writeAtomic(manifestTarget, manifestJson))

        const rev = yield* store
          .create({
            components: staged.components,
            text: staged.text,
            files: staged.files,
          })
          .pipe(Effect.orDie)

        const testsPassed = checks.filter((c) => c.ok).length
        const diffLines = diff.split("\n").length
        yield* store
          .adopt(rev.id, {
            why: "Initial environment bootstrap",
            evidence: new Harness.Evidence({
              diffLines,
              testsPassed,
              testsFailed: 0,
            }),
          })
          .pipe(Effect.orDie)

        yield* store.activate(rev.id).pipe(Effect.orDie)
        yield* materialize.materialize()
        yield* projectEnvironment.markInitialized()

        return yield* setState(
          new Harness.BootstrapReport({
            status: "verified",
            revisionID: rev.id,
            diff,
            checks,
          }),
        )
      }).pipe(
        Effect.tapError((error) =>
          setState(
            new Harness.BootstrapReport({
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            }),
          ),
        ),
        Effect.ensuring(cleanupStaging),
      )
    })

    return Service.of({ status, bootstrap })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    EnvironmentService.node,
    Flag.node,
    Form.node,
    Global.node,
    HarnessMaterialize.node,
    HarnessStore.node,
    Location.node,
    ProjectEnvironment.node,
    Runner.node,
  ],
})
