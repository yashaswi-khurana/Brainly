import { EOL } from "node:os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { findProject, manifestJSON, readManifest, summary } from "./common"

export default Runtime.handler(
  Commands.commands.environment.commands.show,
  Effect.fn("cli.environment.show")(function* (input) {
    const project = yield* Effect.promise(() => findProject())
    const filepath = project.manifestPath
    if (filepath === undefined) {
      process.stdout.write("No environment manifest found." + EOL)
      return
    }
    const manifest = yield* Effect.promise(() => readManifest(filepath))
    process.stdout.write(input.json ? manifestJSON(manifest) : summary(manifest, filepath))
  }),
)
