import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect } from "effect"
import { ServerConnection } from "../../../services/server-connection"

export const connect = Effect.fnUntraced(function* () {
  const { endpoint } = yield* ServerConnection.resolve()
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  return { client, location: { directory: process.cwd() } }
})
