import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ensureMarketplaceClient, formatInstalledList, locationQuery, reportMarketplaceError } from "./common"

const handler = Effect.fn("cli.marketplace.list")(function* (
  input: Runtime.Input<typeof Commands.commands.marketplace.commands.list>,
) {
  const client = yield* ensureMarketplaceClient()
  const result = yield* Effect.tryPromise({
    try: (signal) => client.experimental.marketplace.installed({ location: locationQuery() }, { signal }),
    catch: (cause) => cause,
  })
  const items = input.global ? result.data.filter((entry) => entry.scope === "global") : result.data
  if (input.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + EOL)
    return
  }
  process.stdout.write(formatInstalledList(items) + EOL)
})

export default Runtime.handler(Commands.commands.marketplace.commands.list, (input) =>
  handler(input).pipe(Effect.catch(reportMarketplaceError)),
)
