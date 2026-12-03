import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { confirmAction, ensureMarketplaceClient, locationQuery, reportMarketplaceError, resolveScope } from "./common"

const handler = Effect.fn("cli.marketplace.remove")(function* (
  input: Runtime.Input<typeof Commands.commands.marketplace.commands.remove>,
) {
  const scope = resolveScope(input.global)
  const confirmed = yield* confirmAction(`Remove ${input.id} from ${scope} scope?`, input.yes)
  if (!confirmed) return

  const client = yield* ensureMarketplaceClient()
  yield* Effect.tryPromise({
    try: (signal) =>
      client.experimental.marketplace.remove({ id: input.id, scope, location: locationQuery() }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(`Removed ${input.id} (${scope}).` + EOL)
})

export default Runtime.handler(Commands.commands.marketplace.commands.remove, (input) =>
  handler(input).pipe(Effect.catch(reportMarketplaceError)),
)
