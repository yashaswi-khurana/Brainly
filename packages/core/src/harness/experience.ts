export * as HarnessExperience from "./experience.js"

import crypto from "node:crypto"
import fsPromises from "node:fs/promises"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"
import { Harness } from "@opencode/schema/harness"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Flag } from "../flag.js"
import { AbsolutePath, NonNegativeInt } from "../schema.js"
import { HarnessStore } from "./store.js"

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /sk-[A-Za-z0-9]{16,}/u,
  /ghp_[A-Za-z0-9]{20,}/u,
  /AKIA[0-9A-Z]{16}/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][^"'\s]{8,}["']/iu,
]

const MESSAGE_OR_CONTENT_PATTERNS: ReadonlyArray<RegExp> = [
  /```[\s\S]*```/u,
  /\b(?:user_message|assistant_message|file_content|raw_content)\s*[:=]/iu,
]

const MAX_CUE_CHARS = 160
const MAX_LESSON_CHARS = 400

const DEFAULT_IMPROVEMENT_PROMPT = [
  "# Improvement Harness",
  "",
  "Propose minimal, evidence-backed harness revisions.",
  "Never store message text, file contents, or secrets.",
  "",
  "## Adopted Lessons",
].join("\n") + "\n"

const PromptVersionEntry = Schema.Struct({
  version: NonNegativeInt,
  hash: Schema.NonEmptyString,
  createdAt: NonNegativeInt,
  reason: Schema.NonEmptyString,
})

const PromptVersionIndex = Schema.Struct({
  currentVersion: NonNegativeInt,
  versions: Schema.Array(PromptVersionEntry),
})
type PromptVersionIndex = typeof PromptVersionIndex.Type

const decodePromptVersionIndex = Schema.decodeUnknownSync(PromptVersionIndex)
const encodePromptVersionIndex = Schema.encodeSync(PromptVersionIndex)
const decodeExperience = Schema.decodeUnknownSync(Harness.Experience)
const decodeEvidence = Schema.decodeUnknownSync(Harness.Evidence)

export class DisabledError extends Schema.TaggedError<DisabledError>()("HarnessExperience.DisabledError", {}) {
  override get message() {
    return "Harness feature flag is disabled"
  }
}

export class ValidationError extends Schema.TaggedError<ValidationError>()("HarnessExperience.ValidationError", {
  message: Schema.String,
}) {}

export class SecretDetectedError extends Schema.TaggedError<SecretDetectedError>()(
  "HarnessExperience.SecretDetectedError",
  {
    field: Schema.String,
  },
) {
  override get message() {
    return `Potential secret detected in ${this.field}`
  }
}

export type Error = DisabledError | ValidationError | SecretDetectedError

export interface DomainInput {
  readonly domain?: string
  readonly touchedPaths?: ReadonlyArray<string>
  readonly labels?: ReadonlyArray<string>
}

export interface ImprovementLessonInput {
  readonly revisionID: string
  readonly whatChanged: string
  readonly evidence: Harness.Evidence
  readonly cue: string
}

export interface ImprovementPromptState {
  readonly path: AbsolutePath
  readonly version: number
  readonly content: string
}

export interface Interface {
  readonly experienceFile: (domain: string) => AbsolutePath
  readonly improvementPromptPath: AbsolutePath
  readonly read: (domain: string) => Effect.Effect<ReadonlyArray<Harness.Experience>>
  readonly append: (domain: string, experience: Harness.Experience) => Effect.Effect<Harness.Experience, Error>
  readonly readImprovementPrompt: () => Effect.Effect<ImprovementPromptState, DisabledError>
  readonly writeImprovementPrompt: (
    content: string,
    reason?: string,
  ) => Effect.Effect<ImprovementPromptState, Error>
  readonly appendImprovementLesson: (
    input: ImprovementLessonInput,
  ) => Effect.Effect<ImprovementPromptState, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/HarnessExperience") {}

function sanitizeDomain(raw: string): string | undefined {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9_-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
  if (!normalized || normalized === "." || normalized === "..") return undefined
  return normalized
}

function domainFromPath(filePath: string): string | undefined {
  const posix = filePath.replaceAll("\\", "/").replace(/^\.\/+/, "")
  const parts = posix.split("/").filter((part) => part.length > 0 && part !== "." && part !== "..")
  if (parts.length === 0) return undefined
  if ((parts[0] === "packages" || parts[0] === "apps" || parts[0] === "src") && parts[1]) {
    return sanitizeDomain(parts[1])
  }
  return sanitizeDomain(parts[0]!)
}

export function resolveDomain(input: DomainInput): string {
  if (input.domain !== undefined) {
    const explicit = sanitizeDomain(input.domain)
    if (explicit) return explicit
  }

  for (const label of input.labels ?? []) {
    const trimmed = label.trim()
    const prefixed = /^(?:domain|area)\s*:\s*(.+)$/iu.exec(trimmed)
    const candidate = sanitizeDomain(prefixed ? prefixed[1]! : trimmed)
    if (candidate) return candidate
  }

  const counts = new Map<string, number>()
  for (const touched of input.touchedPaths ?? []) {
    const candidate = domainFromPath(touched)
    if (!candidate) continue
    counts.set(candidate, (counts.get(candidate) ?? 0) + 1)
  }

  let best: string | undefined
  let bestCount = 0
  for (const [candidate, count] of [...counts.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best ?? "general"
}

export function containsSecret(value: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(value))
}

function assertSafeText(field: string, value: string, maxChars: number) {
  if (containsSecret(value)) {
    throw new SecretDetectedError({ field })
  }
  if (/[\r\n]/u.test(value)) {
    throw new ValidationError({ message: `${field} must be a single line without raw file/message blocks` })
  }
  if (value.length > maxChars) {
    throw new ValidationError({ message: `${field} exceeds ${maxChars} characters` })
  }
  if (MESSAGE_OR_CONTENT_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new ValidationError({ message: `${field} appears to contain raw message text or file content` })
  }
}

function assertSafePromptContent(content: string) {
  if (containsSecret(content)) {
    throw new SecretDetectedError({ field: "improvement_prompt" })
  }
}

function formatExperienceBlock(exp: Harness.Experience): string {
  const lines = [
    `## [${exp.cue}]`,
    `- **Cue:** ${exp.cue}`,
    `- **Lesson:** ${exp.lesson}`,
    ...(exp.confidence !== undefined ? [`- **Confidence:** ${exp.confidence}`] : []),
    `- **Evidence:** \`${JSON.stringify(exp.evidence)}\``,
  ]
  return lines.join("\n")
}

function parseExperienceMarkdown(domain: string, content: string): ReadonlyArray<Harness.Experience> {
  const sections = content.split(/^## \[/mu).slice(1)
  const items: Harness.Experience[] = []
  for (const section of sections) {
    const cueMatch = /^- \*\*Cue:\*\* (.+)$/mu.exec(section)
    const lessonMatch = /^- \*\*Lesson:\*\* (.+)$/mu.exec(section)
    const confidenceMatch = /^- \*\*Confidence:\*\* ([0-9.]+)$/mu.exec(section)
    const evidenceMatch = /^- \*\*Evidence:\*\* `(\{[^`]+\})`/mu.exec(section)
    if (!cueMatch || !lessonMatch || !evidenceMatch) continue
    const evidence = decodeEvidence(JSON.parse(evidenceMatch[1]!))
    items.push(
      decodeExperience({
        cue: cueMatch[1]!.trim(),
        lesson: lessonMatch[1]!.trim(),
        evidence,
        ...(confidenceMatch ? { confidence: Number.parseFloat(confidenceMatch[1]!) } : {}),
      }),
    )
  }
  void domain
  return items
}

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex")
}

async function readTextOptional(filePath: string): Promise<string | undefined> {
  try {
    return await fsPromises.readFile(filePath, "utf8")
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const store = yield* HarnessStore.Service
    const experienceRoot = path.join(store.root, "experience")
    const improvementDir = path.join(store.root, "improvement")
    const improvementPromptPath = AbsolutePath.make(path.join(improvementDir, "prompt.md"))
    const improvementVersionsPath = path.join(improvementDir, "versions.json")
    const improvementHistoryDir = path.join(improvementDir, "history")

    const experienceFile = (domain: string) => {
      const safe = sanitizeDomain(domain) ?? "general"
      return AbsolutePath.make(path.join(experienceRoot, safe, "EXPERIENCE.md"))
    }

    const requireEnabled = Effect.fnUntraced(function* () {
      if (!(yield* flags.enabled("harness"))) return yield* new DisabledError()
    })

    const read = Effect.fn("HarnessExperience.read")(function* (domain: string) {
      if (!(yield* flags.enabled("harness"))) return []
      const safe = sanitizeDomain(domain) ?? "general"
      const raw = yield* Effect.promise(() => readTextOptional(experienceFile(safe)))
      if (raw === undefined) return []
      return parseExperienceMarkdown(safe, raw)
    })

    const append = Effect.fn("HarnessExperience.append")(function* (domain: string, input: Harness.Experience) {
      yield* requireEnabled()
      const safe = sanitizeDomain(domain) ?? "general"
      const validated = yield* Effect.try({
        try: () => {
          const exp = decodeExperience(input)
          assertSafeText("cue", exp.cue, MAX_CUE_CHARS)
          assertSafeText("lesson", exp.lesson, MAX_LESSON_CHARS)
          return exp
        },
        catch: (error) =>
          error instanceof ValidationError || error instanceof SecretDetectedError
            ? error
            : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
      })

      const filePath = experienceFile(safe)
      yield* Effect.promise(async () => {
        const existing = await readTextOptional(filePath)
        const header = existing ?? `# Experience Library: ${safe}\n`
        const separator = header.endsWith("\n\n") ? "" : header.endsWith("\n") ? "\n" : "\n\n"
        const next = `${header}${separator}${formatExperienceBlock(validated)}\n`
        await HarnessStore.writeAtomic(filePath, next)
      })
      return validated
    })

    const syncPromptVersion = async (content: string, reason: string): Promise<ImprovementPromptState> => {
      const rawIndex = await readTextOptional(improvementVersionsPath)
      const index: PromptVersionIndex =
        rawIndex !== undefined ? decodePromptVersionIndex(JSON.parse(rawIndex)) : { currentVersion: 0, versions: [] }
      const hash = sha256(content)
      const latest = index.versions.at(-1)
      if (latest && latest.hash === hash) {
        return { path: improvementPromptPath, version: index.currentVersion, content }
      }
      const nextVersion = index.currentVersion + 1
      const versionFile = path.join(improvementHistoryDir, `v${String(nextVersion).padStart(6, "0")}.md`)
      await HarnessStore.writeAtomic(versionFile, content)
      await HarnessStore.writeAtomic(improvementPromptPath, content)
      const nextIndex: PromptVersionIndex = {
        currentVersion: nextVersion,
        versions: [
          ...index.versions,
          {
            version: nextVersion,
            hash,
            createdAt: Date.now(),
            reason,
          },
        ],
      }
      await HarnessStore.writeAtomic(
        improvementVersionsPath,
        JSON.stringify(encodePromptVersionIndex(nextIndex), null, 2) + "\n",
      )
      return { path: improvementPromptPath, version: nextVersion, content }
    }

    const readImprovementPrompt = Effect.fn("HarnessExperience.readImprovementPrompt")(function* () {
      yield* requireEnabled()
      return yield* Effect.promise(async () => {
        const existing = await readTextOptional(improvementPromptPath)
        if (existing === undefined) {
          return syncPromptVersion(DEFAULT_IMPROVEMENT_PROMPT, "initialize")
        }
        return syncPromptVersion(existing, "external_edit")
      })
    })

    const writeImprovementPrompt = Effect.fn("HarnessExperience.writeImprovementPrompt")(function* (
      content: string,
      reason = "manual_update",
    ) {
      yield* requireEnabled()
      yield* Effect.try({
        try: () => assertSafePromptContent(content),
        catch: (error) =>
          error instanceof SecretDetectedError
            ? error
            : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
      })
      return yield* Effect.promise(() => syncPromptVersion(content, reason))
    })

    const appendImprovementLesson = Effect.fn("HarnessExperience.appendImprovementLesson")(function* (
      input: ImprovementLessonInput,
    ) {
      yield* requireEnabled()
      yield* Effect.try({
        try: () => {
          assertSafeText("cue", input.cue, MAX_CUE_CHARS)
          assertSafeText("whatChanged", input.whatChanged, MAX_LESSON_CHARS)
          decodeEvidence(input.evidence)
        },
        catch: (error) =>
          error instanceof ValidationError || error instanceof SecretDetectedError
            ? error
            : new ValidationError({ message: error instanceof Error ? error.message : String(error) }),
      })

      const current = yield* readImprovementPrompt()
      const line = `- [${input.cue}] (${input.revisionID}) changed: ${input.whatChanged} | evidence: ${JSON.stringify(input.evidence)}`
      const prefix = current.content.endsWith("\n") ? current.content : `${current.content}\n`
      const nextContent = `${prefix}${line}\n`
      return yield* Effect.promise(() => syncPromptVersion(nextContent, `adopt:${input.revisionID}`))
    })

    return Service.of({
      experienceFile,
      improvementPromptPath,
      read,
      append,
      readImprovementPrompt,
      writeImprovementPrompt,
      appendImprovementLesson,
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, HarnessStore.node],
})
