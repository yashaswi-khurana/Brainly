import { expect, test } from "bun:test"
import { OpenApi } from "effect/http-api"
import { ClientApi } from "../src/client.js"

test("experimental harness group registers status, bootstrap, revisions, rollback, mode, and improve", () => {
  const doc = OpenApi.fromApi(ClientApi)
  const expected: ReadonlyArray<readonly [string, "get" | "post", string]> = [
    ["/api/experimental/harness/status", "get", "experimental.harness.status"],
    ["/api/experimental/harness/bootstrap", "post", "experimental.harness.bootstrap"],
    ["/api/experimental/harness/revisions", "get", "experimental.harness.revisions"],
    ["/api/experimental/harness/rollback", "post", "experimental.harness.rollback"],
    ["/api/experimental/harness/mode", "get", "experimental.harness.mode.get"],
    ["/api/experimental/harness/mode", "post", "experimental.harness.mode.set"],
    ["/api/experimental/harness/improve", "post", "experimental.harness.improve"],
  ]

  for (const [routePath, method, identifier] of expected) {
    const operation = doc.paths[routePath]?.[method]
    expect(operation).toBeDefined()
    expect(operation?.operationId).toBe(identifier)
    expect(operation?.description).toContain("Experimental: may change without compatibility guarantees.")
  }
})
