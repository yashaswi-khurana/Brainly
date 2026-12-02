export * as EnvironmentBriefing from "./briefing.js"

import { Manifest } from "@opencode/schema/environment"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Flag } from "../flag.js"
import { ProjectEnvironment } from "./manifest.js"

/** The report section a caller can ask for instead of the whole briefing. */
export const Section = Schema.Literals(["isolation", "toolchain", "commands", "capabilities", "drift"])
export type Section = typeof Section.Type

export const Drift = Schema.Struct({
  field: Schema.String,
  expected: Schema.String,
  actual: Schema.String,
})
export interface Drift extends Schema.Schema.Type<typeof Drift> {}

export const Isolation = Schema.Struct({
  provider: Schema.String,
  guarantee: Schema.String,
  network: Schema.String,
  filesystem: Schema.String,
  allow: Schema.Array(Schema.String),
})
export interface Isolation extends Schema.Schema.Type<typeof Isolation> {}

export const Toolchain = Schema.Struct({
  runtime: Schema.optional(Schema.String),
  packageManager: Schema.optional(Schema.String),
  versions: Schema.Record(Schema.String, Schema.String),
  observed: Schema.Struct({
    packageManager: Schema.optional(Schema.String),
    lockfile: Schema.optional(Schema.String),
    versions: Schema.Record(Schema.String, Schema.String),
  }),
})
export interface Toolchain extends Schema.Schema.Type<typeof Toolchain> {}

export const Commands = Schema.Record(Schema.String, Schema.String)
export type Commands = typeof Commands.Type

export const Capabilities = Schema.Struct({
  skills: Schema.Array(Schema.String),
  plugins: Schema.Array(Schema.String),
  mcp: Schema.Array(Schema.String),
})
export interface Capabilities extends Schema.Schema.Type<typeof Capabilities> {}

export const Bootstrap = Schema.Struct({
  verified: Schema.Boolean,
  verifiedAt: Schema.optional(Schema.Number),
  checks: Schema.Number,
})
export interface Bootstrap extends Schema.Schema.Type<typeof Bootstrap> {}

export const Report = Schema.Struct({
  manifestPath: Schema.String,
  manifestError: Schema.optional(Schema.String),
  isolation: Schema.optional(Isolation),
  toolchain: Schema.optional(Toolchain),
  commands: Commands,
  capabilities: Capabilities,
  bootstrap: Bootstrap,
  drift: Schema.Array(Drift),
})
export interface Report extends Schema.Schema.Type<typeof Report> {}

export interface Interface {
  /** The project environment briefing, or undefined when the flag is off or no manifest exists. */
  readonly read: () => Effect.Effect<Report | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/EnvironmentBriefing") {}

/** Characters the whole `<env>` block may use, so the briefing cannot crowd out conversation history. */
export const BUDGET = 6_000

/** Names shown per capability list before the rest are summarized. */
const MAX_NAMES = 20

const logical = "logical only: config, data scoping and permissions are separated; processes and network are not"

const guarantee = (provider: Manifest["isolation"]["provider"]) => {
  switch (provider) {
    case "local":
    case "worktree":
      return logical
    case "sandbox":
      return "commands and files run inside the workspace sandbox"
    case "container":
      return "commands and files run inside a container"
  }
}

/** Turns the resolved manifest and what the environment reported into the briefing document. */
export const fromReport = (report: ProjectEnvironment.Report): Report | undefined => {
  const manifest = report.manifest
  if (!manifest)
    return report.manifestPath === undefined
      ? undefined
      : {
          manifestPath: report.manifestPath,
          ...(report.manifestError !== undefined ? { manifestError: report.manifestError } : {}),
          commands: {},
          capabilities: { skills: [], plugins: [], mcp: [] },
          bootstrap: { verified: false, checks: 0 },
          drift: [],
        }

  const declared = manifest.toolchain
  const bootstrap = manifest.bootstrap
  return {
    manifestPath: report.manifestPath ?? "",
    isolation: {
      provider: manifest.isolation.provider,
      guarantee: guarantee(manifest.isolation.provider),
      network: manifest.isolation.network,
      filesystem: manifest.isolation.filesystem,
      allow: [...(manifest.isolation.allow ?? [])].sort(),
    },
    toolchain: {
      ...(declared?.runtime !== undefined ? { runtime: declared.runtime } : {}),
      ...(declared?.packageManager !== undefined ? { packageManager: declared.packageManager } : {}),
      versions: sortRecord(declared?.versions ?? {}),
      observed: {
        ...(report.observed.packageManager !== undefined ? { packageManager: report.observed.packageManager } : {}),
        ...(report.observed.lockfile !== undefined ? { lockfile: report.observed.lockfile } : {}),
        versions: sortRecord(report.observed.tools),
      },
    },
    commands: sortCommands(manifest.commands),
    capabilities: {
      skills: sorted(manifest.capabilities?.skills ?? []),
      plugins: sorted(manifest.capabilities?.plugins ?? []),
      mcp: sorted(manifest.capabilities?.mcp ?? []),
    },
    bootstrap: {
      verified: bootstrap !== undefined && bootstrap.checks.length > 0 && bootstrap.checks.every((check) => check.ok),
      ...(bootstrap?.verifiedAt !== undefined ? { verifiedAt: bootstrap.verifiedAt } : {}),
      checks: bootstrap?.checks.length ?? 0,
    },
    drift: [...report.drift].sort((a, b) => a.field.localeCompare(b.field)),
  }
}

/** The briefing as report lines, without the surrounding `<env>` block. */
export const lines = (report: Report): ReadonlyArray<string> => {
  if (report.manifestError !== undefined)
    return [`  Project environment: invalid manifest at ${report.manifestPath}`, `  ${report.manifestError}`]
  return [
    ...isolationLines(report),
    ...toolchainLines(report),
    ...driftLines(report),
    ...commandLines(report),
    ...capabilityLines(report),
    ...bootstrapLines(report),
  ]
}

/** The briefing as one string, without the surrounding `<env>` block. */
export const format = (report: Report) => lines(report).join("\n")

/** One report section as text, without the surrounding `<env>` block. */
export const formatSection = (report: Report, section: Section): string => {
  switch (section) {
    case "isolation":
      return isolationLines(report).join("\n")
    case "toolchain":
      return toolchainLines(report).join("\n")
    case "commands":
      return commandLines(report).join("\n")
    case "capabilities":
      return capabilityLines(report).join("\n")
    case "drift":
      return driftLines(report).join("\n")
  }
}

/** Wraps the base environment lines and briefing in `<env>`, dropping briefing lines past the budget. */
export const box = (base: ReadonlyArray<string>, briefing: ReadonlyArray<string>, budget = BUDGET) => {
  let kept = [...briefing]
  const wrap = (value: ReadonlyArray<string>) => ["<env>", ...value, "</env>"].join("\n")
  while (kept.length > 0 && wrap([...base, ...kept, "  ... (briefing truncated)"]).length > budget) kept.pop()
  return wrap(kept.length < briefing.length ? [...base, ...kept, "  ... (briefing truncated)"] : [...base, ...briefing])
}

const isolationLines = (report: Report) => {
  const isolation = report.isolation
  if (!isolation) return []
  const network =
    isolation.provider === "local" || isolation.provider === "worktree"
      ? `${isolation.network} (declared; not enforced by logical isolation)`
      : `${isolation.network}${isolation.allow.length > 0 ? ` (allowed: ${isolation.allow.join(", ")})` : ""}`
  return [
    `  Isolation: ${isolation.provider} — ${isolation.guarantee}`,
    `  Network: ${network}; file access: ${isolation.filesystem}`,
  ]
}

const toolchainLines = (report: Report) => {
  const toolchain = report.toolchain
  if (!toolchain) return []
  const declared = [
    toolchain.runtime === undefined ? undefined : `runtime ${toolchain.runtime}`,
    toolchain.packageManager === undefined ? undefined : `package manager ${toolchain.packageManager}`,
  ].filter((value): value is string => value !== undefined)
  const versions = entries(toolchain.versions)
  const observed = entries(toolchain.observed.versions)
  const manager =
    toolchain.observed.packageManager === undefined
      ? []
      : [
          `package manager ${toolchain.observed.packageManager}${toolchain.observed.lockfile === undefined ? "" : ` (${toolchain.observed.lockfile})`}`,
        ]
  const seen = [...manager, ...observed]
  return [
    ...(declared.length === 0 ? [`  Toolchain: none declared`] : [`  Toolchain: ${declared.join(", ")}`]),
    ...(versions.length === 0 ? [] : [`  Versions declared: ${versions.join(", ")}`]),
    ...(seen.length === 0 ? [] : [`  Observed: ${seen.join(", ")}`]),
  ]
}

const driftLines = (report: Report) =>
  report.drift.length === 0
    ? ["  Drift: none"]
    : [
        "  Drift:",
        ...report.drift.map((drift) => `    ${drift.field}: declared ${drift.expected}, observed ${drift.actual}`),
      ]

const commandLines = (report: Report) => {
  const commands = Object.entries(report.commands)
  if (commands.length === 0) return ["  Commands: none declared"]
  return ["  Commands:", ...commands.map(([name, command]) => `    ${name}: ${command}`)]
}

const capabilityLines = (report: Report) => {
  const { skills, plugins, mcp } = report.capabilities
  if (skills.length + plugins.length + mcp.length === 0) return ["  Capabilities: none declared"]
  return [
    `  Capabilities: ${plural(skills.length, "skill")}, ${plural(plugins.length, "plugin")}, ${plural(mcp.length, "MCP server")}`,
    ...(skills.length === 0 ? [] : [nameLine("Skills", skills)]),
    ...(plugins.length === 0 ? [] : [nameLine("Plugins", plugins)]),
    ...(mcp.length === 0 ? [] : [nameLine("MCP servers", mcp)]),
  ]
}

const bootstrapLines = (report: Report) =>
  report.bootstrap.verified
    ? [
        `  Bootstrap: verified${report.bootstrap.verifiedAt === undefined ? "" : ` at ${new Date(report.bootstrap.verifiedAt).toISOString()}`} (${plural(report.bootstrap.checks, "check")})`,
      ]
    : ["  Bootstrap: not verified"]

const nameLine = (label: string, names: ReadonlyArray<string>) => {
  const shown = names.slice(0, MAX_NAMES)
  const rest = names.length - shown.length
  return `    ${label} (${names.length}): ${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}`
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`

const entries = (record: Readonly<Record<string, string>>) =>
  Object.entries(record).map(([name, version]) => `${name} ${version}`)

const sorted = (values: ReadonlyArray<string>) => [...new Set(values)].sort((a, b) => a.localeCompare(b))

const sortRecord = (record: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(record)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([a], [b]) => a.localeCompare(b)),
  )

const sortCommands = (commands: Manifest["commands"]) =>
  Object.fromEntries(
    Object.entries(commands ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .sort(([a], [b]) => a.localeCompare(b)),
  )

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flag = yield* Flag.Service
    const environment = yield* ProjectEnvironment.Service
    return Service.of({
      read: () =>
        Effect.gen(function* () {
          if (!(yield* flag.enabled("project_environment"))) return undefined
          return fromReport(yield* environment.read())
        }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Flag.node, ProjectEnvironment.node],
})
