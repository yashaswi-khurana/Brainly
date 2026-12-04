import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.run,
  Effect.fn("cli.harness.run")(function* (input) {
    const { client, location } = yield* connect()
    const sessionID = Option.getOrUndefined(input.session)
    const result = (
      yield* Effect.promise(() =>
        client.experimental["server.harness"].improve({
          location,
          ...(sessionID !== undefined ? { sessionID } : {}),
        }),
      )
    ).data

    const lines = [
      `Candidate revision: ${result.revision.id}`,
      `Changed components: ${result.changedComponents.length > 0 ? result.changedComponents.join(", ") : "none"}`,
      `Probed: ${result.probed ? "yes" : "no"}`,
      ...(result.evidence ? [`Evidence: ${JSON.stringify(result.evidence)}`] : []),
      ...(result.diff.trim().length > 0 ? ["", result.diff.trimEnd()] : []),
      "",
      "Note: `harness run` proposes (and probes in probe mode) only — it does not adopt the candidate revision.",
    ]
    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
