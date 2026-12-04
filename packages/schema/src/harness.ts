export * as Harness from "./harness.js"

import { Schema } from "effect"
import { ProjectEnvironment } from "./environment.js"
import { NonNegativeInt, PositiveInt, optional } from "./schema.js"

export const Component = Schema.Literals([
  "system_prompt",
  "guardrails",
  "memory",
  "tool_guidance",
  "skills",
  "sub_agents",
  "scripts",
  "plugins",
]).annotate({
  identifier: "Harness.Component",
  description: "One of the eight components of the agent harness.",
})
export type Component = typeof Component.Type

export const Mode = Schema.Literals(["off", "suggest", "probe"]).annotate({
  identifier: "Harness.Mode",
  description: "How the harness optimization loop operates.",
})
export type Mode = typeof Mode.Type

export class Budgets extends Schema.Class<Budgets>("Harness.Budgets")({
  maxProbes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8 })).annotate({
    description: "Maximum number of probe revisions to run (0 to 8).",
  }),
  maxTokens: NonNegativeInt.annotate({
    description: "Maximum token budget across probe runs.",
  }),
  maxDurationMs: NonNegativeInt.annotate({
    description: "Maximum wall-clock duration in milliseconds.",
  }),
}) {}

export class Evidence extends Schema.Class<Evidence>("Harness.Evidence")({
  diffLines: NonNegativeInt.annotate({
    description: "Total lines changed in the candidate revision.",
  }),
  testsPassed: NonNegativeInt.pipe(optional).annotate({
    description: "Number of tests that passed.",
  }),
  testsFailed: NonNegativeInt.pipe(optional).annotate({
    description: "Number of tests that failed.",
  }),
  toolErrors: NonNegativeInt.pipe(optional).annotate({
    description: "Number of tool errors observed.",
  }),
  steps: NonNegativeInt.pipe(optional).annotate({
    description: "Number of agent steps taken.",
  }),
  tokens: NonNegativeInt.pipe(optional).annotate({
    description: "Total tokens consumed.",
  }),
  durationMs: NonNegativeInt.pipe(optional).annotate({
    description: "Elapsed duration in milliseconds.",
  }),
}) {}

export class Experience extends Schema.Class<Experience>("Harness.Experience")({
  cue: Schema.NonEmptyString.annotate({
    description: "Short cue or pattern identifier describing when the lesson applies.",
  }),
  lesson: Schema.NonEmptyString.annotate({
    description: "Concise takeaway distilled from the evidence.",
  }),
  evidence: Evidence.annotate({
    description: "Quantitative metrics supporting the lesson.",
  }),
  confidence: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))
    .pipe(optional)
    .annotate({
      description: "Confidence score between 0 and 1.",
    }),
}) {}

export const ComponentVersions = Schema.Struct({
  system_prompt: Schema.Finite.pipe(optional),
  guardrails: Schema.Finite.pipe(optional),
  memory: Schema.Finite.pipe(optional),
  tool_guidance: Schema.Finite.pipe(optional),
  skills: Schema.Finite.pipe(optional),
  sub_agents: Schema.Finite.pipe(optional),
  scripts: Schema.Finite.pipe(optional),
  plugins: Schema.Finite.pipe(optional),
}).annotate({
  identifier: "Harness.ComponentVersions",
  description: "Numeric version or weight per harness component.",
})
export type ComponentVersions = typeof ComponentVersions.Type

export const RevisionBase = Schema.Struct({
  id: Schema.NonEmptyString.annotate({
    description: "Unique identifier for this harness revision.",
  }),
  parent: Schema.NonEmptyString.pipe(optional).annotate({
    description: "Identifier of the parent revision, if any.",
  }),
  createdAt: NonNegativeInt.annotate({
    description: "Epoch milliseconds when the revision was created.",
  }),
  adopted: Schema.Boolean.annotate({
    description: "Whether this revision was adopted into the active harness.",
  }),
  why: Schema.NonEmptyString.pipe(optional).annotate({
    description: "Short rationale for adopting the revision. Required when adopted is true.",
  }),
  evidence: Evidence.pipe(optional).annotate({
    description: "Quantitative evidence for the revision. Required when adopted is true.",
  }),
  components: ComponentVersions.annotate({
    description: "Updated component versions or weights in this revision.",
  }),
}).annotate({ identifier: "Harness.Revision" })

export interface Revision extends Schema.Schema.Type<typeof Revision> {}
export const Revision = RevisionBase.check(
  Schema.makeFilter((revision) => {
    if (!revision.adopted) return undefined
    if (revision.why === undefined) return "Adopted revisions must include why"
    if (revision.evidence === undefined) return "Adopted revisions must include evidence"
    return undefined
  }),
)

export interface CorrectionSignal extends Schema.Schema.Type<typeof CorrectionSignal> {}
export const CorrectionSignal = Schema.Struct({
  type: Schema.tag("correction"),
  sessionID: Schema.NonEmptyString,
  messageID: Schema.NonEmptyString.pipe(optional),
  count: PositiveInt,
}).annotate({ identifier: "Harness.CorrectionSignal" })

export interface ToolFailureSignal extends Schema.Schema.Type<typeof ToolFailureSignal> {}
export const ToolFailureSignal = Schema.Struct({
  type: Schema.tag("tool_failure"),
  sessionID: Schema.NonEmptyString,
  toolID: Schema.NonEmptyString,
  callID: Schema.NonEmptyString.pipe(optional),
  count: PositiveInt,
}).annotate({ identifier: "Harness.ToolFailureSignal" })

export interface CommandFailureSignal extends Schema.Schema.Type<typeof CommandFailureSignal> {}
export const CommandFailureSignal = Schema.Struct({
  type: Schema.tag("command_failure"),
  sessionID: Schema.NonEmptyString,
  commandID: Schema.NonEmptyString,
  exitCode: Schema.Int,
  count: PositiveInt,
}).annotate({ identifier: "Harness.CommandFailureSignal" })

export interface ChurnSignal extends Schema.Schema.Type<typeof ChurnSignal> {}
export const ChurnSignal = Schema.Struct({
  type: Schema.tag("churn"),
  sessionID: Schema.NonEmptyString,
  fileID: Schema.NonEmptyString.pipe(optional),
  edits: NonNegativeInt,
  steps: NonNegativeInt,
}).annotate({ identifier: "Harness.ChurnSignal" })

export interface BudgetSignal extends Schema.Schema.Type<typeof BudgetSignal> {}
export const BudgetSignal = Schema.Struct({
  type: Schema.tag("budget"),
  sessionID: Schema.NonEmptyString,
  tokens: NonNegativeInt.pipe(optional),
  durationMs: NonNegativeInt.pipe(optional),
  probes: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "Harness.BudgetSignal" })

export type Signal =
  | CorrectionSignal
  | ToolFailureSignal
  | CommandFailureSignal
  | ChurnSignal
  | BudgetSignal
export const Signal = Schema.Union([
  CorrectionSignal,
  ToolFailureSignal,
  CommandFailureSignal,
  ChurnSignal,
  BudgetSignal,
]).pipe(Schema.toTaggedUnion("type"), Schema.annotate({ identifier: "Harness.Signal" }))

export class Config extends Schema.Class<Config>("Harness.Config")({
  mode: Mode,
  budgets: Budgets,
  domains: Schema.Array(Schema.NonEmptyString).pipe(optional).annotate({
    description: "Optional domain identifiers scoping harness optimization.",
  }),
}) {}

export const BootstrapStatus = Schema.Literals([
  "uninitialized",
  "running",
  "awaiting_approval",
  "verified",
  "failed",
]).annotate({
  identifier: "Harness.BootstrapStatus",
  description: "Current lifecycle state of environment and harness bootstrap.",
})
export type BootstrapStatus = typeof BootstrapStatus.Type

export class BootstrapReport extends Schema.Class<BootstrapReport>("Harness.BootstrapReport")({
  status: BootstrapStatus,
  revisionID: Schema.NonEmptyString.pipe(optional),
  diff: Schema.String.pipe(optional),
  checks: Schema.Array(ProjectEnvironment.BootstrapCheck).pipe(optional),
  error: Schema.String.pipe(optional),
}) {}
