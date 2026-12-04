import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.mode,
  Effect.fn("cli.harness.mode")(function* (input) {
    const { client, location } = yield* connect()
    const mode = Option.getOrUndefined(input.mode)
    if (mode === undefined) {
      const current = (yield* Effect.promise(() => client.experimental["server.harness"].mode.get({ location }))).data
      process.stdout.write(
        `Mode: ${current.mode}${EOL}Budgets: maxProbes=${current.budgets.maxProbes}, maxTokens=${current.budgets.maxTokens}, maxDurationMs=${current.budgets.maxDurationMs}${EOL}`,
      )
      return
    }
    const updated = (yield* Effect.promise(() => client.experimental["server.harness"].mode.set({ location, mode }))).data
    process.stdout.write(`Harness mode set to ${updated.mode}` + EOL)
  }),
)
