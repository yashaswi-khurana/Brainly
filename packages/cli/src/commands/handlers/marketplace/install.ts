import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  confirmAction,
  ensureMarketplaceClient,
  formatInstallEntry,
  formatPreview,
  locationQuery,
  reportMarketplaceError,
  resolveScope,
} from "./common"

const handler = Effect.fn("cli.marketplace.install")(function* (
  input: Runtime.Input<typeof Commands.commands.marketplace.commands.install>,
) {
  const client = yield* ensureMarketplaceClient()
  const scope = resolveScope(input.global)
  const version = Option.getOrUndefined(input.version)
  const location = locationQuery()
  const preview = yield* Effect.tryPromise({
    try: (signal) => client.experimental.marketplace.preview({ id: input.id, location, version, scope }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(formatPreview(preview.data, scope) + EOL)

  const confirmed = yield* confirmAction(`Install ${preview.data.id} into ${scope} scope?`, input.yes)
  if (!confirmed) return

  const installed = yield* Effect.tryPromise({
    try: (signal) =>
      client.experimental.marketplace.install({ id: input.id, version: preview.data.version ?? version, scope, location }, { signal }),
    catch: (cause) => cause,
  })
  process.stdout.write(formatInstallEntry(installed.data) + EOL)
})

export default Runtime.handler(Commands.commands.marketplace.commands.install, (input) =>
  handler(input).pipe(Effect.catch(reportMarketplaceError)),
)
