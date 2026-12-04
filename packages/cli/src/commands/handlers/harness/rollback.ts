import { EOL } from "node:os"
import { confirm, isCancel } from "@clack/prompts"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.rollback,
  Effect.fn("cli.harness.rollback")(function* (input) {
    if (!input.yes) {
      const ok = yield* Effect.promise(() =>
        confirm({
          message: `Roll back active harness to revision ${input.id}?`,
          initialValue: false,
        }),
      )
      if (isCancel(ok) || !ok) {
        process.stdout.write("Rollback cancelled" + EOL)
        return
      }
    }

    const { client, location } = yield* connect()
    const result = (yield* Effect.promise(() => client.experimental["server.harness"].rollback({ location, id: input.id }))).data
    const prev = result.previousRevisionID ? ` (previous: ${result.previousRevisionID})` : ""
    process.stdout.write(`Rolled back to ${result.revision.id}${prev}` + EOL)
  }),
)
