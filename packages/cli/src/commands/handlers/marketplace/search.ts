import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensureMarketplaceClient, formatSearchResults, locationQuery, reportMarketplaceError } from "./common"

const handler = Effect.fn("cli.marketplace.search")(function* (
  input: Runtime.Input<typeof Commands.commands.marketplace.commands.search>,
) {
  const client = yield* ensureMarketplaceClient()
  const query = Option.getOrUndefined(input.query)
  const type = Option.getOrUndefined(input.type)
  const result = yield* Effect.tryPromise({
    try: (signal) => client.experimental.marketplace.search({ location: locationQuery(), query, type }, { signal }),
    catch: (cause) => cause,
  })
  if (input.json) {
    process.stdout.write(JSON.stringify(result.data, null, 2) + EOL)
    return
  }
  process.stdout.write(formatSearchResults(result.data) + EOL)
})

export default Runtime.handler(Commands.commands.marketplace.commands.search, (input) =>
  handler(input).pipe(Effect.catch(reportMarketplaceError)),
)
