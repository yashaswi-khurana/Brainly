export * as EnvironmentTool from "./environment.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { EnvironmentBriefing } from "../../environment/briefing.js"
import { Flag } from "../../flag.js"

export const name = "environment"

export const Input = Schema.Struct({
  section: Schema.optional(EnvironmentBriefing.Section).annotate({
    description:
      "A single part of the project environment report to return. Omit it for the whole report: isolation, toolchain and drift, commands, capabilities, and bootstrap state.",
  }),
})

export const Output = Schema.Struct({
  section: Schema.NullOr(EnvironmentBriefing.Section),
  manifest: Schema.NullOr(Schema.String),
  manifestError: Schema.optional(Schema.String),
  isolation: Schema.optional(EnvironmentBriefing.Isolation),
  toolchain: Schema.optional(EnvironmentBriefing.Toolchain),
  commands: Schema.optional(EnvironmentBriefing.Commands),
  capabilities: Schema.optional(EnvironmentBriefing.Capabilities),
  bootstrap: Schema.optional(EnvironmentBriefing.Bootstrap),
  drift: Schema.optional(Schema.Array(EnvironmentBriefing.Drift)),
})

export const description = [
  "Read the project environment report resolved from .opencode/environment.json.",
  "It covers the isolation provider and its guarantees, the toolchain and any drift from what is installed, the declared working commands, the capability inventory, bootstrap state, and drift.",
  "Pass a section to read only that part.",
].join(" ")

export const Plugin = {
  id: "opencode.tool.environment",
  effect: Effect.fn("EnvironmentTool.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("project_environment"))) return
    const briefing = yield* EnvironmentBriefing.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: true },
          description,
          input: Input,
          output: Output,
          execute: (input) =>
            Effect.map(briefing.read(), (report) => {
              if (!report)
                return {
                  output: { section: input.section ?? null, manifest: null },
                  content: "No project environment manifest was found.",
                }
              const section = input.section
              return {
                output: {
                  section: section ?? null,
                  manifest: report.manifestPath,
                  ...(report.manifestError === undefined ? {} : { manifestError: report.manifestError }),
                  ...(section === undefined || section === "isolation" ? { isolation: report.isolation } : {}),
                  ...(section === undefined || section === "toolchain" ? { toolchain: report.toolchain } : {}),
                  ...(section === undefined || section === "commands" ? { commands: report.commands } : {}),
                  ...(section === undefined || section === "capabilities" ? { capabilities: report.capabilities } : {}),
                  ...(section === undefined ? { bootstrap: report.bootstrap } : {}),
                  ...(section === undefined || section === "drift" ? { drift: report.drift } : {}),
                },
                content:
                  section === undefined
                    ? [`Manifest: ${report.manifestPath}`, EnvironmentBriefing.format(report)].join("\n")
                    : EnvironmentBriefing.formatSection(report, section),
              }
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
