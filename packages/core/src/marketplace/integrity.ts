export * as MarketplaceIntegrity from "./integrity.js"

import { Hash } from "@opencode/util/hash"
import { Effect, Schema } from "effect"
import type { Marketplace } from "@opencode/schema/marketplace"

export class MismatchError extends Schema.TaggedError<MismatchError>()("Marketplace.IntegrityMismatchError", {
  expected: Schema.String,
  actual: Schema.String,
  subject: Schema.String,
}) {
  override get message() {
    return `Integrity mismatch for ${this.subject}: expected ${this.expected}, got ${this.actual}`
  }
}

function toBuffer(input: Uint8Array | string): Buffer {
  if (typeof input === "string") return Buffer.from(input, "utf8")
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
}

export function sha256Hex(input: Uint8Array | string): string {
  return Hash.sha256(toBuffer(input))
}

export function digest(input: Uint8Array | string): Marketplace.Integrity {
  return `sha256:${sha256Hex(input)}`
}

/**
 * Computes the sha256 digest over a list of files sorted by relative path:
 * each line is `path + NUL + sha256hex(bytes) + LF`.
 */
export function digestFiles(entries: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array | string }>): Marketplace.Integrity {
  const manifest = entries
    .toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => `${entry.path}\0${sha256Hex(entry.bytes)}\n`)
    .join("")
  return digest(manifest)
}

export function verify(
  input: Uint8Array | string,
  expected: Marketplace.Integrity,
  subject: string,
): Effect.Effect<void, MismatchError> {
  const actual = digest(input)
  if (actual === expected) return Effect.void
  return Effect.fail(new MismatchError({ expected, actual, subject }))
}

export function verifyFiles(
  entries: ReadonlyArray<{ readonly path: string; readonly bytes: Uint8Array | string }>,
  expected: Marketplace.Integrity,
  subject: string,
): Effect.Effect<void, MismatchError> {
  const actual = digestFiles(entries)
  if (actual === expected) return Effect.void
  return Effect.fail(new MismatchError({ expected, actual, subject }))
}
