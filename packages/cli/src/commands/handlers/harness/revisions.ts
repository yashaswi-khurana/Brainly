import { EOL } from "node:os"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.revisions,
  Effect.fn("cli.harness.revisions")(function* () {
    const { client, location } = yield* connect()
    const data = (yield* Effect.promise(() => client.experimental["server.harness"].revisions({ location }))).data
    if (data.revisions.length === 0) {
      process.stdout.write("No harness revisions found" + EOL)
      return
    }

    const rows = data.revisions.map((rev) => [
      rev.id === data.active ? `* ${rev.id}` : `  ${rev.id}`,
      rev.adopted ? "adopted" : "candidate",
      rev.parent ?? "-",
      rev.why ?? "-",
    ])
    const table = [["  ID", "STATE", "PARENT", "WHY"], ...rows]
    const widths = [0, 1, 2].map((index) => Math.max(...table.map((row) => row[index]!.length)))
    const output = table
      .map((row) => `${row[0]!.padEnd(widths[0]!)}  ${row[1]!.padEnd(widths[1]!)}  ${row[2]!.padEnd(widths[2]!)}  ${row[3]!}`)
      .join(EOL)
    process.stdout.write(output + EOL)
  }),
)
