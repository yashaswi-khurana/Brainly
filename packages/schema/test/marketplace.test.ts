import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Marketplace } from "../src/marketplace.js"

const integrity = `sha256:${"a".repeat(64)}`

const decodeItem = (input: unknown) => Schema.decodeUnknownSync(Marketplace.Item, { onExcessProperty: "ignore" })(input)
const encodeItem = Schema.encodeSync(Marketplace.Item)
const decodeIndex = (input: unknown) =>
  Schema.decodeUnknownSync(Marketplace.Index, { onExcessProperty: "ignore" })(input)
const encodeIndex = Schema.encodeSync(Marketplace.Index)

const minimal = {
  id: "docs",
  type: "mcp",
  name: "Docs",
  description: "Search the documentation.",
  version: "1.0.0",
  source: { type: "local", path: "/opt/docs" },
  integrity,
} as const

const skill = {
  id: "review",
  type: "skill",
  name: "Review",
  description: "Review a diff.",
  version: "1.2.3",
  source: { type: "http", base: "https://market.example.com/skills/review" },
  integrity,
  files: ["SKILL.md", "guide.md"],
} as const

const full = {
  schemaVersion: 1,
  items: [
    {
      ...skill,
      publisher: "acme",
      homepage: "https://example.com/review",
      permissions: {
        commands: ["git"],
        network: ["github.com"],
        env: ["GITHUB_TOKEN"],
        filesystem: ["src"],
      },
      requirements: { minVersion: "2.0.0", platforms: ["linux", "darwin"] },
      tags: ["review", "git"],
    },
    {
      id: "lint",
      type: "plugin",
      name: "Lint",
      description: "Run the linter.",
      version: "0.4.0",
      source: { type: "npm", package: "@acme/lint" },
      integrity,
    },
    {
      id: "issues",
      type: "mcp",
      name: "Issues",
      description: "Read issue trackers.",
      version: "2.0.0",
      source: { type: "git", repository: "https://github.com/acme/issues", ref: "v2.0.0" },
      integrity,
    },
    {
      id: "starter",
      type: "bundle",
      name: "Starter",
      description: "A starter bundle.",
      version: "0.1.0",
      source: { type: "local", path: "./starter" },
      integrity,
      files: ["starter.md", "templates/app.ts"],
    },
  ],
} as const

describe("Marketplace.Index", () => {
  test("round-trips a complete index", () => {
    expect(encodeIndex(decodeIndex(full))).toEqual(full)
  })

  test("omits absent optional fields", () => {
    const index = { schemaVersion: 1, items: [minimal] } as const
    expect(encodeIndex(decodeIndex(index))).toEqual(index)
  })

  test("rejects an unsupported schema version", () => {
    expect(() => decodeIndex({ ...full, schemaVersion: 2 })).toThrow()
    expect(() => decodeIndex({ items: [] })).toThrow()
  })

  test("rejects an unknown item type", () => {
    expect(() => decodeIndex({ schemaVersion: 1, items: [{ ...minimal, type: "theme" }] })).toThrow()
  })

  test("ignores unknown fields at the decode boundary", () => {
    expect(encodeIndex(decodeIndex({ ...full, unknown: true }))).toEqual(full)
  })
})

describe("Marketplace.Item", () => {
  test("round-trips every source variant", () => {
    for (const item of full.items) expect(encodeItem(decodeItem(item))).toEqual(item)
  })

  test("rejects malformed integrity digests", () => {
    for (const value of [
      `sha256:${"a".repeat(63)}`,
      `sha256:${"a".repeat(65)}`,
      `sha256:${"g".repeat(64)}`,
      `md5:${"a".repeat(64)}`,
      "sha256:",
      "",
    ])
      expect(() => decodeItem({ ...minimal, integrity: value })).toThrow()
  })

  test("rejects ids that are not safe slugs", () => {
    for (const id of ["", "Review", "review/skill", "../review", ".review", "review skill", "review\\skill"])
      expect(() => decodeItem({ ...minimal, id })).toThrow()
  })

  test("rejects unknown or incomplete sources", () => {
    for (const source of [
      { type: "http" },
      { type: "git" },
      { type: "npm" },
      { type: "local" },
      { type: "ftp", base: "x" },
    ])
      expect(() => decodeItem({ ...minimal, source })).toThrow()
  })

  test("requires skill and bundle items to list SKILL.md or <id>.md", () => {
    for (const item of [skill, { ...skill, id: "starter", type: "bundle" }]) {
      expect(encodeItem(decodeItem({ ...item, files: ["SKILL.md"] }))).toMatchObject({ files: ["SKILL.md"] })
      expect(
        encodeItem(decodeItem({ ...item, files: [item.id === "starter" ? "starter.md" : "review.md"] })),
      ).toMatchObject({
        files: [item.id === "starter" ? "starter.md" : "review.md"],
      })
    }
    expect(() => decodeItem({ ...skill, files: ["guide.md"] })).toThrow()
    expect(() => decodeItem({ ...skill, files: [] })).toThrow()
    expect(() => decodeItem({ ...skill, files: undefined })).toThrow()
  })

  test("does not require files for other item types", () => {
    expect(encodeItem(decodeItem({ ...minimal, type: "plugin" }))).not.toHaveProperty("files")
    expect(encodeItem(decodeItem(minimal))).not.toHaveProperty("files")
  })
})

describe("Marketplace.Lock", () => {
  const lock = {
    schemaVersion: 1,
    installs: [
      {
        id: "review",
        version: "1.2.3",
        type: "skill",
        integrity,
        scope: "global",
        installedAt: 1_700_000_000_000,
        source: { type: "git", repository: "https://github.com/acme/review", ref: "v1.2.3" },
      },
      {
        id: "docs",
        version: "1.0.0",
        type: "mcp",
        integrity,
        scope: "project",
        installedAt: 0,
        source: { type: "npm", package: "@acme/docs-mcp" },
      },
    ],
  } as const

  const decodeLock = (input: unknown) =>
    Schema.decodeUnknownSync(Marketplace.Lock, { onExcessProperty: "ignore" })(input)

  test("round-trips installs", () => {
    expect(Schema.encodeSync(Marketplace.Lock)(decodeLock(lock))).toEqual(lock)
  })

  test("rejects an unsupported schema version", () => {
    expect(() => decodeLock({ ...lock, schemaVersion: 2 })).toThrow()
  })

  test("rejects an unknown install scope", () => {
    for (const scope of ["workspace", "user", ""])
      expect(() => decodeLock({ ...lock, installs: [{ ...lock.installs[0], scope }] })).toThrow()
  })

  test("rejects invalid installed timestamps and integrity", () => {
    expect(() => decodeLock({ ...lock, installs: [{ ...lock.installs[0], installedAt: -1 }] })).toThrow()
    expect(() => decodeLock({ ...lock, installs: [{ ...lock.installs[0], integrity: "sha256:short" }] })).toThrow()
  })
})

describe("Marketplace namespace", () => {
  test("exports the canonical namespace from the barrel", async () => {
    const barrel = await import("../src/index.js")
    expect(barrel.Marketplace).toBe(Marketplace)
  })

  test("exported identifiers are stable and unique", () => {
    const identifiers = [
      Marketplace.ItemType,
      Marketplace.ID,
      Marketplace.Integrity,
      Marketplace.HttpSource,
      Marketplace.GitSource,
      Marketplace.NpmSource,
      Marketplace.LocalSource,
      Marketplace.Source,
      Marketplace.Permissions,
      Marketplace.Requirement,
      Marketplace.Item,
      Marketplace.Index,
      Marketplace.InstallScope,
      Marketplace.Install,
      Marketplace.Lock,
    ].map((schema) => schema.ast.annotations?.identifier)

    expect(identifiers.every((identifier) => typeof identifier === "string")).toBe(true)
    expect(new Set(identifiers).size).toBe(identifiers.length)
  })
})
