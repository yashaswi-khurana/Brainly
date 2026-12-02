import { EOL } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import {
  FILE,
  detect,
  detected,
  findProject,
  manifestJSON,
  merge,
  readManifest,
  summary,
  writeManifest,
} from "./common"

export default Runtime.handler(
  Commands.commands.environment.commands.init,
  Effect.fn("cli.environment.init")(function* (input) {
    const project = yield* Effect.promise(() => findProject())
    const filepath = project.manifestPath ?? path.join(project.root, FILE)
    const detection = yield* Effect.promise(() => detect(project.root))
    const next = detected(detection)
    const manifest =
      input.force || project.manifestPath === undefined
        ? next
        : merge(yield* Effect.promise(() => readManifest(filepath)), next)
    yield* Effect.promise(() => writeManifest(filepath, manifest))
    process.stdout.write(
      input.json ? manifestJSON(manifest) : `Initialized ${filepath}${EOL}${summary(manifest, filepath)}`,
    )
  }),
)
