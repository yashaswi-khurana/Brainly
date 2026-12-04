export * as HarnessPropose from "./propose.js"

import crypto from "node:crypto"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { createTwoFilesPatch } from "diff"
import { Context, Effect, Layer, Option, Ref, Schema } from "effect"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Config } from "../config.js"
import { ConfigMarkdown } from "../config/markdown.js"
import { Flag } from "../flag.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { canonicalJson } from "../util/canonical-json.js"
import { MAX_TOTAL_CHARS } from "./instructions.js"
import { HarnessExperience } from "./experience.js"
import { HarnessStore, textComponents, type TextComponent } from "./store.js"

export const MAX_COMPONENT_CHARS = 12_000
export const MAX_FILE_BYTES = 64_000
export const MAX_TOTAL_BYTES = 256_000
export const DEFAULT_PROPOSE_BUDGETS = {
  maxTokens: 50_000,
  maxDurationMs: 60_000,
} as const

const OVERLAY_DIR_TO_COMPONENT: Readonly<Record<string, Harness.Component>> = {
  skills: "skills",
  sub_agents: "sub_agents",
  scripts: "scripts",
  plugin: "plugins",
}

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /sk-[A-Za-z0-9]{16,}/u,
  /ghp_[A-Za-z0-9]{20,}/u,
  /AKIA[0-9A-Z]{16}/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"'\s]{8,}["']/iu,
]

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessPropose.DisabledError", {}) {
  override get message() {
    return "Harness feature flag is disabled"
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("HarnessPropose.NotFoundError", {
  id: Schema.String,
}) {
  override get message() {
    return `Baseline harness revision not found: ${this.id}`
  }
}

export class RunnerError extends Schema.TaggedError<RunnerError>()("HarnessPropose.RunnerError", {
  message: Schema.String,
}) {}

export class ValidationError extends Schema.TaggedError<ValidationError>()("HarnessPropose.ValidationError", {
  message: Schema.String,
}) {}

export class BudgetExceededError extends Schema.TaggedError<BudgetExceededError>()(
  "HarnessPropose.BudgetExceededError",
  {
    message: Schema.String,
  },
) {}

export class SecretDetectedError extends Schema.TaggedError<SecretDetectedError>()(
  "HarnessPropose.SecretDetectedError",
  {
    path: Schema.String,
  },
) {
  override get message() {
    return `Potential secret detected in staged file: ${this.path}`
  }
}

export type Error =
  | DisabledError
  | NotFoundError
  | RunnerError
  | ValidationError
  | BudgetExceededError
  | SecretDetectedError

export interface RunnerInput {
  readonly signal: Harness.Signal
  readonly baseline?: Harness.Revision
  readonly experiences: ReadonlyArray<Harness.Experience>
  readonly stagingDir: AbsolutePath
  readonly prompt: string
  readonly maxTokens: number
  readonly maxDurationMs: number
}

export interface RunnerResult {
  readonly tokens: number
  readonly durationMs?: number
}

export interface RunnerInterface {
  readonly run: (input: RunnerInput) => Effect.Effect<RunnerResult, RunnerError>
}

export class Runner extends Context.Service<Runner, RunnerInterface>()("@opencode/HarnessProposeRunner") {
  static readonly node = makeLocationNode({
    service: Runner,
    layer: Layer.succeed(Runner, {
      run: () =>
        Effect.fail(
          new RunnerError({
            message: "No interactive improver runner configured",
          }),
        ),
    }),
    deps: [],
  })
}

export interface ProposeInput {
  readonly signal: Harness.Signal
  readonly baseline?: string
  readonly experiences?: ReadonlyArray<Harness.Experience>
  readonly domain?: string
  readonly touchedPaths?: ReadonlyArray<string>
  readonly labels?: ReadonlyArray<string>
}

export interface Candidate {
  readonly revision: Harness.Revision
  readonly changedComponents: ReadonlyArray<Harness.Component>
  readonly diff: string
  readonly tokens: number
  readonly durationMs: number
}

export interface Interface {
  readonly propose: (input: ProposeInput) => Effect.Effect<Candidate, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessPropose") {}

function signalKey(signal: Harness.Signal, baselineId?: string, domain?: string) {
  return crypto
    .createHash("sha256")
    .update(canonicalJson({ baselineId: baselineId ?? null, domain: domain ?? null, signal }))
    .digest("hex")
}

function buildPrompt(input: {
  readonly signal: Harness.Signal
  readonly baseline?: Harness.Revision
  readonly experiences: ReadonlyArray<Harness.Experience>
  readonly improvementPrompt: string
  readonly stagingDir: string
  readonly maxTokens: number
  readonly maxDurationMs: number
}) {
  const lines = [
    input.improvementPrompt.trimEnd(),
    "",
    `Propose a minimal candidate harness revision in ${input.stagingDir}.`,
    `Signal: ${JSON.stringify(input.signal)}`,
    `Baseline revision: ${input.baseline?.id ?? "none"}`,
    `Allowed components: ${Harness.Component.literals.join(", ")}`,
    `Budgets: maxTokens=${input.maxTokens}, maxDurationMs=${input.maxDurationMs}, maxTotalTextChars=${MAX_TOTAL_CHARS}`,
  ]
  if (input.experiences.length > 0) {
    lines.push("Domain experiences:")
    for (const exp of input.experiences) {
      lines.push(`- [${exp.cue}] ${exp.lesson}`)
    }
  }
  return lines.join("\n")
}

async function copyDirContents(srcDir: string, destDir: string, out: Map<string, string>, prefix = "") {
  let entries: import("node:fs").Dirent[]
  try {
    entries = await fsPromises.readdir(srcDir, { withFileTypes: true })
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return
    throw error
  }
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name
    if (entry.isDirectory()) {
      await fsPromises.mkdir(destPath, { recursive: true })
      await copyDirContents(srcPath, destPath, out, rel)
      continue
    }
    if (!entry.isFile()) continue
    const content = await fsPromises.readFile(srcPath, "utf8")
    await fsPromises.mkdir(path.dirname(destPath), { recursive: true })
    await fsPromises.writeFile(destPath, content)
    out.set(rel, content)
  }
}

async function scanStaging(stagingDir: string) {
  const realRoot = await fsPromises.realpath(stagingDir)
  const files = new Map<string, string>()

  const walk = async (dir: string, prefix: string) => {
    const entries = await fsPromises.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name
      const stat = await fsPromises.lstat(full)
      if (stat.isSymbolicLink()) {
        const target = await fsPromises.realpath(full)
        if (!target.startsWith(realRoot + path.sep)) {
          throw new ValidationError({ message: `Symlink escapes staging directory: ${rel}` })
        }
      }
      if (stat.isDirectory()) {
        await walk(full, rel)
        continue
      }
      if (!stat.isFile()) continue
      if (stat.size > MAX_FILE_BYTES) {
        throw new ValidationError({ message: `Staged file exceeds ${MAX_FILE_BYTES} bytes: ${rel}` })
      }
      const content = await fsPromises.readFile(full, "utf8")
      files.set(rel, content)
    }
  }

  await walk(stagingDir, "")
  return files
}

function validateStagedFiles(files: Map<string, string>) {
  let totalBytes = 0
  let totalTextChars = 0
  const text: Partial<Record<TextComponent, string>> = {}
  const overlayFiles: Record<string, string> = {}

  const textFileSet = new Set<string>(textComponents.map((c) => `${c}.md`))

  for (const [rel, content] of files) {
    totalBytes += Buffer.byteLength(content, "utf8")
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new ValidationError({ message: `Total staged size exceeds ${MAX_TOTAL_BYTES} bytes` })
    }

    for (const pattern of SECRET_PATTERNS) {
      if (pattern.test(content)) {
        throw new SecretDetectedError({ path: rel })
      }
    }

    if (rel === "revision.json") continue

    if (textFileSet.has(rel)) {
      const component = rel.replace(/\.md$/, "") as TextComponent
      if (content.length > MAX_COMPONENT_CHARS) {
        throw new ValidationError({
          message: `Component ${component} exceeds ${MAX_COMPONENT_CHARS} characters`,
        })
      }
      totalTextChars += content.length
      if (totalTextChars > MAX_TOTAL_CHARS) {
        throw new ValidationError({
          message: `Total text components exceed ${MAX_TOTAL_CHARS} characters`,
        })
      }
      text[component] = content
      continue
    }

    const top = rel.split("/")[0] ?? ""
    if (!Object.hasOwn(OVERLAY_DIR_TO_COMPONENT, top) || !rel.includes("/")) {
      throw new ValidationError({ message: `Path outside allowed harness components: ${rel}` })
    }

    if (top === "skills" && path.posix.basename(rel) === "SKILL.md") {
      const parsed = ConfigMarkdown.parseOption(content)
      if (
        !parsed ||
        typeof parsed.data.name !== "string" ||
        parsed.data.name.trim().length === 0 ||
        typeof parsed.data.description !== "string" ||
        parsed.data.description.trim().length === 0
      ) {
        throw new ValidationError({ message: `Invalid SKILL.md frontmatter: ${rel}` })
      }
    }

    if (top === "sub_agents" && rel.endsWith(".md")) {
      const parsed = ConfigMarkdown.parseOption(content)
      if (!parsed || typeof parsed.data.description !== "string" || parsed.data.description.trim().length === 0) {
        throw new ValidationError({ message: `Invalid subagent frontmatter: ${rel}` })
      }
    }

    overlayFiles[rel] = content
  }

  return { text, overlayFiles }
}

function diffAndChangedComponents(
  baselineFiles: Map<string, string>,
  stagedFiles: Map<string, string>,
  baselineComponents: Harness.ComponentVersions,
) {
  const allKeys = new Set([...baselineFiles.keys(), ...stagedFiles.keys()])
  allKeys.delete("revision.json")
  const changed = new Set<Harness.Component>()
  const diffs: string[] = []

  for (const key of [...allKeys].toSorted()) {
    const before = baselineFiles.get(key) ?? ""
    const after = stagedFiles.get(key) ?? ""
    if (before === after) continue
    diffs.push(createTwoFilesPatch(key, key, before, after))

    if (key.endsWith(".md") && !key.includes("/")) {
      changed.add(key.replace(/\.md$/, "") as Harness.Component)
      continue
    }
    const top = key.split("/")[0] ?? ""
    const component = OVERLAY_DIR_TO_COMPONENT[top]
    if (component) changed.add(component)
  }

  const changedComponents = [...changed]
  const nextComponents: Record<string, number> = { ...baselineComponents }
  for (const component of changedComponents) {
    nextComponents[component] = (nextComponents[component] ?? 0) + 1
  }

  return {
    diff: diffs.join("\n"),
    changedComponents,
    components: nextComponents as Harness.ComponentVersions,
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const experience = yield* HarnessExperience.Service
    const flags = yield* Flag.Service
    const global = yield* Global.Service
    const runner = yield* Runner
    const store = yield* HarnessStore.Service
    const cache = yield* Ref.make(new Map<string, Candidate>())

    const resolveBudgets = Effect.fnUntraced(function* () {
      const entries = yield* config.entries()
      const configured = Config.latest(entries, "harness")
      return {
        maxTokens: configured?.budgets.maxTokens ?? DEFAULT_PROPOSE_BUDGETS.maxTokens,
        maxDurationMs: configured?.budgets.maxDurationMs ?? DEFAULT_PROPOSE_BUDGETS.maxDurationMs,
      }
    })

    const propose = Effect.fn("HarnessPropose.propose")(function* (input: ProposeInput) {
      if (!(yield* flags.enabled("harness"))) return yield* new DisabledError()

      const baseline =
        input.baseline !== undefined ? yield* store.get(input.baseline) : yield* store.active()
      if (input.baseline !== undefined && baseline === undefined) {
        return yield* new NotFoundError({ id: input.baseline })
      }

      const domain =
        input.domain !== undefined || input.touchedPaths !== undefined || input.labels !== undefined
          ? HarnessExperience.resolveDomain({
              domain: input.domain,
              touchedPaths: input.touchedPaths,
              labels: input.labels,
            })
          : undefined

      const key = signalKey(input.signal, baseline?.id, domain)
      const cached = (yield* Ref.get(cache)).get(key)
      if (cached !== undefined && (yield* store.get(cached.revision.id)) !== undefined) {
        return cached
      }

      const budgets = yield* resolveBudgets()
      const experiences =
        input.experiences ?? (domain !== undefined ? yield* experience.read(domain) : yield* experience.read("general"))
      const improvementPromptState = yield* experience
        .readImprovementPrompt()
        .pipe(Effect.catchTag("HarnessExperience.DisabledError", () => Effect.succeed({ content: "" })))

      const stagingDir = yield* Effect.promise(async () => {
        await fsPromises.mkdir(global.tmp, { recursive: true })
        return AbsolutePath.make(await fsPromises.mkdtemp(path.join(global.tmp, "harness-propose-")))
      })

      const cleanup = Effect.promise(() =>
        fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined),
      )

      return yield* Effect.gen(function* () {
        const baselineFiles = new Map<string, string>()
        if (baseline) {
          yield* Effect.promise(() => copyDirContents(store.revisionDir(baseline.id), stagingDir, baselineFiles))
        }

        const prompt = buildPrompt({
          signal: input.signal,
          baseline,
          experiences,
          improvementPrompt: improvementPromptState.content,
          stagingDir,
          maxTokens: budgets.maxTokens,
          maxDurationMs: budgets.maxDurationMs,
        })

        const started = Date.now()
        const timedResult = yield* runner
          .run({
            signal: input.signal,
            baseline,
            experiences,
            stagingDir,
            prompt,
            maxTokens: budgets.maxTokens,
            maxDurationMs: budgets.maxDurationMs,
          })
          .pipe(Effect.timeoutOption(`${budgets.maxDurationMs} millis`))

        if (Option.isNone(timedResult)) {
          return yield* new BudgetExceededError({
            message: `Improver exceeded maxDurationMs (${budgets.maxDurationMs}ms)`,
          })
        }

        const durationMs = timedResult.value.durationMs ?? Math.max(0, Date.now() - started)
        const tokens = timedResult.value.tokens
        if (tokens > budgets.maxTokens) {
          return yield* new BudgetExceededError({
            message: `Improver consumed ${tokens} tokens, exceeding maxTokens (${budgets.maxTokens})`,
          })
        }
        if (durationMs > budgets.maxDurationMs) {
          return yield* new BudgetExceededError({
            message: `Improver took ${durationMs}ms, exceeding maxDurationMs (${budgets.maxDurationMs}ms)`,
          })
        }

        const stagedFiles = yield* Effect.tryPromise({
          try: () => scanStaging(stagingDir),
          catch: (error) =>
            error instanceof ValidationError
              ? error
              : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
        })

        const validated = yield* Effect.try({
          try: () => validateStagedFiles(stagedFiles),
          catch: (error) =>
            error instanceof ValidationError || error instanceof SecretDetectedError
              ? error
              : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
        })

        const { diff, changedComponents, components } = diffAndChangedComponents(
          baselineFiles,
          stagedFiles,
          baseline?.components ?? {},
        )

        const revision = yield* store
          .create({
            ...(baseline ? { parent: baseline.id } : {}),
            adopted: false,
            components,
            text: validated.text,
            files: validated.overlayFiles,
          })
          .pipe(
            Effect.mapError((error) => new ValidationError({ message: error.message })),
          )

        const candidate: Candidate = {
          revision,
          changedComponents,
          diff,
          tokens,
          durationMs,
        }

        yield* Ref.update(cache, (map) => {
          const next = new Map(map)
          next.set(key, candidate)
          return next
        })

        return candidate
      }).pipe(Effect.ensuring(cleanup))
    })

    return Service.of({ propose })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Flag.node, Global.node, HarnessExperience.node, HarnessStore.node, Location.node, Runner.node],
})
