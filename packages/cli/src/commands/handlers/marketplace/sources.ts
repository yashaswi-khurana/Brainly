import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensureMarketplaceClient, formatSourcesList, locationQuery, reportMarketplaceError } from "./common"

const handler = Effect.fn("cli.marketplace.sources")(function* (
  input: Runtime.Input<typeof Commands.commands.marketplace.commands.sources>,
) {
  const client = yield* ensureMarketplaceClient()
  const result = yield* Effect.tryPromise({
    try: (signal) => client.experimental.marketplace.sources({ location: locationQuery() }, { signal }),
    catch: (cause) => cause,
  })
  if (input.json) {
    process.stdout.write(JSON.stringify(result.data, null, 2) + EOL)
    return
  }
  process.stdout.write(formatSourcesList(result.data) + EOL)
})

export default Runtime.handler(Commands.commands.marketplace.commands.sources, (input) =>
  handler(input).pipe(Effect.catch(reportMarketplaceError)),
)
