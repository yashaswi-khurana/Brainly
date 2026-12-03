import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(Commands.commands.marketplace.commands.source.commands.remove, (input) =>
  Effect.sync(() => {
    process.stderr.write(
      `Removing marketplace source "${input.target}" is not supported via the server protocol; configure marketplace.sources in opencode.json instead.` +
        EOL,
    )
    process.exitCode = 1
  }),
)
