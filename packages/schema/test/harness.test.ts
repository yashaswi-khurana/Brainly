import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import * as HarnessModule from "../src/harness.js"
import { Harness } from "../src/index.js"

const decodeStrict = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })

const decodeIgnore = <S extends Schema.Decoder<unknown>>(schema: S) =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: "ignore" })

const sampleEvidence = {
  diffLines: 12,
  testsPassed: 8,
  testsFailed: 0,
  toolErrors: 0,
  steps: 4,
  tokens: 1_200,
  durationMs: 450,
} as const

describe("Harness", () => {
  test("exports the canonical namespace from the barrel", () => {
    expect(Harness).toBe(HarnessModule.Harness)
  })

  test("validates all eight components and rejects unknown ones", () => {
    const decode = decodeStrict(Harness.Component)
    const components = [
      "system_prompt",
      "guardrails",
      "memory",
      "tool_guidance",
      "skills",
      "sub_agents",
      "scripts",
      "plugins",
    ] as const
    for (const component of components) expect(decode(component)).toBe(component)
    expect(() => decode("prompts")).toThrow()
  })

  test("validates modes", () => {
    const decode = decodeStrict(Harness.Mode)
    for (const mode of ["off", "suggest", "probe"] as const) expect(decode(mode)).toBe(mode)
    expect(() => decode("auto")).toThrow()
  })

  test("validates Budgets bounds", () => {
    const decode = decodeStrict(Harness.Budgets)
    const encode = Schema.encodeSync(Harness.Budgets)

    expect(encode(decode({ maxProbes: 0, maxTokens: 0, maxDurationMs: 0 }))).toEqual({
      maxProbes: 0,
      maxTokens: 0,
      maxDurationMs: 0,
    })
    expect(encode(decode({ maxProbes: 8, maxTokens: 50_000, maxDurationMs: 60_000 }))).toEqual({
      maxProbes: 8,
      maxTokens: 50_000,
      maxDurationMs: 60_000,
    })

    for (const maxProbes of [-1, 9, 1.5]) {
      expect(() => decode({ maxProbes, maxTokens: 100, maxDurationMs: 100 })).toThrow()
    }
    expect(() => decode({ maxProbes: 1, maxTokens: -1, maxDurationMs: 100 })).toThrow()
    expect(() => decode({ maxProbes: 1, maxTokens: 100, maxDurationMs: -1 })).toThrow()
  })

  test("round-trips Evidence and omits absent optional metrics", () => {
    const decode = decodeStrict(Harness.Evidence)
    const encode = Schema.encodeSync(Harness.Evidence)

    expect(encode(decode({ diffLines: 0 }))).toEqual({ diffLines: 0 })
    expect(encode(decode(sampleEvidence))).toEqual(sampleEvidence)
    expect(() => decode({ diffLines: -1 })).toThrow()
  })

  test("round-trips Experience and enforces confidence bounds", () => {
    const decode = decodeStrict(Harness.Experience)
    const encode = Schema.encodeSync(Harness.Experience)

    const minimal = {
      cue: "ts_missing_import",
      lesson: "Check package barrel exports before adding relative imports",
      evidence: { diffLines: 3 },
    } as const
    expect(encode(decode(minimal))).toEqual(minimal)

    const withConfidence = { ...minimal, confidence: 0.85 } as const
    expect(encode(decode(withConfidence))).toEqual(withConfidence)

    expect(() => decode({ ...minimal, confidence: -0.1 })).toThrow()
    expect(() => decode({ ...minimal, confidence: 1.1 })).toThrow()
    expect(() => decode({ ...minimal, cue: "" })).toThrow()
    expect(() => decode({ ...minimal, lesson: "" })).toThrow()
  })

  test("validates Revision and requires why and evidence when adopted", () => {
    const decode = decodeStrict(Harness.Revision)
    const encode = Schema.encodeSync(Harness.Revision)

    const rejected = {
      id: "rev_1",
      createdAt: 1_700_000_000_000,
      adopted: false,
      components: { skills: 2, tool_guidance: 1 },
    } as const
    expect(encode(decode(rejected))).toEqual(rejected)

    const adopted = {
      id: "rev_2",
      parent: "rev_1",
      createdAt: 1_700_000_001_000,
      adopted: true,
      why: "Reduced tool errors on edit retries",
      evidence: sampleEvidence,
      components: { tool_guidance: 2 },
    } as const
    expect(encode(decode(adopted))).toEqual(adopted)

    expect(() =>
      decode({
        id: "rev_bad_no_why",
        createdAt: 1_700_000_001_000,
        adopted: true,
        evidence: sampleEvidence,
        components: {},
      }),
    ).toThrow()

    expect(() =>
      decode({
        id: "rev_bad_no_evidence",
        createdAt: 1_700_000_001_000,
        adopted: true,
        why: "Looks better",
        components: {},
      }),
    ).toThrow()

    expect(() =>
      decode({
        id: "rev_bad_empty_why",
        createdAt: 1_700_000_001_000,
        adopted: true,
        why: "",
        evidence: sampleEvidence,
        components: {},
      }),
    ).toThrow()
  })

  test("round-trips all five Signal variants with IDs and counts only", () => {
    const decode = decodeStrict(Harness.Signal)
    const encode = Schema.encodeSync(Harness.Signal)

    const signals = [
      { type: "correction", sessionID: "ses_1", messageID: "msg_1", count: 1 },
      { type: "tool_failure", sessionID: "ses_1", toolID: "bash", callID: "call_1", count: 2 },
      { type: "command_failure", sessionID: "ses_1", commandID: "cmd_test", exitCode: 1, count: 1 },
      { type: "churn", sessionID: "ses_1", fileID: "file_1", edits: 5, steps: 6 },
      { type: "budget", sessionID: "ses_1", tokens: 10_000, durationMs: 30_000, probes: 2 },
    ] as const

    for (const signal of signals) {
      expect(encode(decode(signal))).toEqual(signal)
    }

    expect(() => decode({ type: "unknown", sessionID: "ses_1" })).toThrow()
  })

  test("forbids raw message text, file contents, and secret fields", () => {
    const forbiddenFields = [
      { text: "raw user message" },
      { content: "const secret = 123" },
      { fileContent: "file body" },
      { secret: "sk-1234" },
      { apiKey: "key-1234" },
      { message: "raw prompt" },
      { output: "stdout" },
      { patch: "@@ -1 +1 @@" },
    ]

    const baseSignal = { type: "correction", sessionID: "ses_1", count: 1 } as const
    const baseRevision = {
      id: "rev_1",
      createdAt: 1_700_000_000_000,
      adopted: false,
      components: { memory: 1 },
    } as const

    for (const extra of forbiddenFields) {
      expect(() => decodeStrict(Harness.Signal)({ ...baseSignal, ...extra })).toThrow()
      expect(Schema.encodeSync(Harness.Signal)(decodeIgnore(Harness.Signal)({ ...baseSignal, ...extra }))).toEqual(
        baseSignal,
      )
      expect(() => decodeStrict(Harness.Revision)({ ...baseRevision, ...extra })).toThrow()
      expect(
        Schema.encodeSync(Harness.Revision)(decodeIgnore(Harness.Revision)({ ...baseRevision, ...extra })),
      ).toEqual(baseRevision)
    }
  })

  test("round-trips Config with and without domains", () => {
    const decode = decodeStrict(Harness.Config)
    const encode = Schema.encodeSync(Harness.Config)

    const minimal = {
      mode: "suggest",
      budgets: { maxProbes: 2, maxTokens: 20_000, maxDurationMs: 30_000 },
    } as const
    expect(encode(decode(minimal))).toEqual(minimal)

    const full = {
      ...minimal,
      mode: "probe",
      domains: ["typescript", "unit-tests"],
    } as const
    expect(encode(decode(full))).toEqual(full)
  })
})
