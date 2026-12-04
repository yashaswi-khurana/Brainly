import { EOL } from "node:os"
import { createTwoFilesPatch } from "diff"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { connect } from "./client"

export default Runtime.handler(
  Commands.commands.harness.commands.diff,
  Effect.fn("cli.harness.diff")(function* (input) {
    const { client, location } = yield* connect()
    const data = (yield* Effect.promise(() => client.experimental["server.harness"].revisions({ location }))).data
    const fromRev = data.revisions.find((item) => item.id === input.from)
    if (!fromRev) return yield* Effect.fail(new Error(`Harness revision not found: ${input.from}`))
    const toRev = data.revisions.find((item) => item.id === input.to)
    if (!toRev) return yield* Effect.fail(new Error(`Harness revision not found: ${input.to}`))

    const fromTexts = data.texts?.[fromRev.id] ?? {}
    const toTexts = data.texts?.[toRev.id] ?? {}
    const keys = [...new Set([...Object.keys(fromTexts), ...Object.keys(toTexts)])].toSorted()

    const patches: string[] = []
    for (const key of keys) {
      const before = fromTexts[key] ?? ""
      const after = toTexts[key] ?? ""
      if (before === after) continue
      patches.push(createTwoFilesPatch(`${fromRev.id}/${key}.md`, `${toRev.id}/${key}.md`, before, after))
    }

    const compBefore = JSON.stringify(fromRev.components, null, 2) + "\n"
    const compAfter = JSON.stringify(toRev.components, null, 2) + "\n"
    if (compBefore !== compAfter) {
      patches.push(createTwoFilesPatch(`${fromRev.id}/components.json`, `${toRev.id}/components.json`, compBefore, compAfter))
    }

    if (patches.length === 0) {
      process.stdout.write(`No differences between ${fromRev.id} and ${toRev.id}` + EOL)
      return
    }
    process.stdout.write(patches.join(EOL) + EOL)
  }),
)
