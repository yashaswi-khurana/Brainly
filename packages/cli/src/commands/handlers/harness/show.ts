import { EOL } from "node:os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.show,
  Effect.fn("cli.harness.show")(function* (input) {
    const { client, location } = yield* connect()
    const data = (yield* Effect.promise(() => client.experimental["server.harness"].revisions({ location }))).data
    const rev = data.revisions.find((item) => item.id === input.id)
    if (!rev) {
      return yield* Effect.fail(new Error(`Harness revision not found: ${input.id}`))
    }

    const lines = [
      `Revision: ${rev.id}${rev.id === data.active ? " (active)" : ""}`,
      `Adopted: ${rev.adopted}`,
      `Parent: ${rev.parent ?? "-"}`,
      `Created: ${new Date(rev.createdAt).toISOString()}`,
      ...(rev.why ? [`Why: ${rev.why}`] : []),
      ...(rev.evidence ? [`Evidence: ${JSON.stringify(rev.evidence)}`] : []),
      `Components: ${JSON.stringify(rev.components)}`,
    ]

    const texts = data.texts?.[rev.id]
    if (texts && Object.keys(texts).length > 0) {
      lines.push("Texts:")
      for (const [component, content] of Object.entries(texts).toSorted(([a], [b]) => a.localeCompare(b))) {
        lines.push(`--- ${component}.md ---`)
        lines.push(content.trimEnd())
      }
    }

    process.stdout.write(lines.join(EOL) + EOL)
  }),
)
