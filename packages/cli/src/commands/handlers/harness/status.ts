import { EOL } from "node:os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.status,
  Effect.fn("cli.harness.status")(function* () {
    const { client, location } = yield* connect()
    const report = (yield* Effect.promise(() => client.experimental["server.harness"].status({ location }))).data
    const lines = [
      `Status: ${report.status}`,
      ...(report.revisionID ? [`Revision: ${report.revisionID}`] : []),
      ...(report.error ? [`Error: ${report.error}`] : []),
      ...(report.checks && report.checks.length > 0
        ? [
            "Checks:",
            ...report.checks.map(
              (check) => `  ${check.ok ? "✓" : "✗"} ${check.command} (${check.durationMs}ms)`,
            ),
          ]
        : []),
    ]
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
