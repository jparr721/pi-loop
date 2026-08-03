import { describe, expect, it } from "vitest";
import { LoopValidationError } from "../../src/domain/errors.js";
import { newJobId, newToken, sha256Hex } from "../../src/domain/ids.js";
import { parseBarrier, parseLease, parseTaskFile } from "../../src/domain/schema.js";
import type {
  DispatchBarrierV1,
  DurableJobV1,
  LeaseV1,
  TaskFileV1,
} from "../../src/domain/types.js";

const validJob: DurableJobV1 = {
  id: "12ab34cd",
  sessionId: "session-1",
  sessionFile: "/tmp/session.jsonl",
  kind: "cron",
  promptMode: "inline",
  prompt: "Check the build",
  createdAt: 1_700_000_000_000,
  expiresAt: 1_700_604_800_000,
  nextScheduledAt: 1_700_000_060_000,
  nextRunAt: 1_700_000_060_500,
  lastRunAt: null,
  runCount: 0,
  jitterMs: 500,
  state: "scheduled",
  iterationStartedAt: null,
  lastError: null,
  cron: "* * * * *",
  recurring: true,
  wakeupReason: null,
  fallbackCount: 0,
};

const validFile: TaskFileV1 = { version: 1, revision: 0, jobs: [validJob] };

function fileWith(changes: Partial<DurableJobV1>): unknown {
  return { ...validFile, jobs: [{ ...validJob, ...changes }] };
}

const validLease: LeaseV1 = {
  version: 1,
  token: "a".repeat(32),
  processInstanceId: "123e4567-e89b-42d3-a456-426614174000",
  pid: 123,
  sessionId: "session-1",
  sessionFile: "/tmp/session.jsonl",
  acquiredAt: 1_700_000_000_000,
  expiresAt: 1_700_000_015_000,
};

const validBarrier: DispatchBarrierV1 = {
  version: 1,
  sessionKey: "b".repeat(64),
  sessionId: "session-1",
  sessionFile: "/tmp/session.jsonl",
  taskId: "12ab34cd",
  occurrenceToken: "c".repeat(16),
  envelopedPromptSha256: "d".repeat(64),
  processInstanceId: "123e4567-e89b-42d3-a456-426614174000",
  pid: 123,
  state: "pending",
  createdAt: 1_700_000_000_000,
  startedAt: null,
};

describe("task file schema", () => {
  it("parses the exact version-1 fixture", () => {
    expect(parseTaskFile(validFile)).toEqual(validFile);
  });

  it.each([
    ["unknown field", { ...validFile, extra: true }],
    ["unknown job field", fileWith({ extra: true } as Partial<DurableJobV1>)],
    ["future version", { ...validFile, version: 2 }],
    ["unsafe revision", { ...validFile, revision: Number.MAX_SAFE_INTEGER + 1 }],
    ["unsafe run count", fileWith({ runCount: Number.MAX_SAFE_INTEGER + 1 })],
    ["negative run count", fileWith({ runCount: -1 })],
    ["fractional timestamp", fileWith({ createdAt: 1.5 })],
    ["relative session file", fileWith({ sessionFile: "session.jsonl" })],
  ])("rejects %s", (_name, value) => {
    expect(() => parseTaskFile(value)).toThrow(LoopValidationError);
  });

  it.each([
    ["cron without an expression", { kind: "cron", cron: null }],
    ["cron awaiting a decision", { kind: "cron", state: "awaiting_decision" }],
    ["cron with an iteration timestamp", { kind: "cron", iterationStartedAt: 1 }],
    ["inline job with an empty prompt", { promptMode: "inline", prompt: "" }],
    ["maintenance job with a stored prompt", { promptMode: "maintenance", prompt: "work" }],
    ["wakeup with cron", { kind: "wakeup", cron: "* * * * *", jitterMs: 0 }],
    ["non-recurring wakeup", { kind: "wakeup", cron: null, recurring: false, jitterMs: 0 }],
    ["jittered wakeup", { kind: "wakeup", cron: null, recurring: true, jitterMs: 1 }],
    [
      "awaiting wakeup without iteration timestamp",
      { kind: "wakeup", cron: null, recurring: true, jitterMs: 0, state: "awaiting_decision" },
    ],
    [
      "scheduled wakeup with iteration timestamp",
      { kind: "wakeup", cron: null, recurring: true, jitterMs: 0, iterationStartedAt: 1 },
    ],
    ["paused job without an error", { state: "paused_error", lastError: null }],
    ["scheduled job with an error", { state: "scheduled", lastError: "failure" }],
    ["mismatched jittered time", { nextRunAt: validJob.nextRunAt + 1 }],
  ])("rejects invalid state: %s", (_name, changes) => {
    expect(() => parseTaskFile(fileWith(changes as Partial<DurableJobV1>))).toThrow(
      LoopValidationError,
    );
  });

  it("measures bounded strings as UTF-8 bytes", () => {
    expect(parseTaskFile(fileWith({ prompt: "é".repeat(12_500) }))).toBeDefined();
    expect(() => parseTaskFile(fileWith({ prompt: `${"é".repeat(12_500)}a` }))).toThrow(
      LoopValidationError,
    );
    expect(() => parseTaskFile(fileWith({ cron: "é".repeat(129) }))).toThrow(LoopValidationError);
    expect(() => parseTaskFile(fileWith({ wakeupReason: "é".repeat(1_001) }))).toThrow(
      LoopValidationError,
    );
    expect(() =>
      parseTaskFile(fileWith({ state: "paused_error", lastError: "é".repeat(1_001) })),
    ).toThrow(LoopValidationError);
  });

  it("bounds validation error output", () => {
    let error: unknown;
    try {
      parseTaskFile(fileWith({ prompt: "x".repeat(100_000) }));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(LoopValidationError);
    expect(Buffer.byteLength((error as Error).message, "utf8")).toBeLessThanOrEqual(2_000);
  });
});

describe("coordination schemas", () => {
  it("parses exact lease and barrier fixtures", () => {
    expect(parseLease(validLease)).toEqual(validLease);
    expect(parseBarrier(validBarrier)).toEqual(validBarrier);
    expect(
      parseBarrier({ ...validBarrier, state: "running", startedAt: validBarrier.createdAt + 1 }),
    ).toBeDefined();
  });

  it.each([
    ["short lease token", { ...validLease, token: "a".repeat(31) }],
    ["uppercase lease token", { ...validLease, token: "A".repeat(32) }],
    ["invalid lease UUID", { ...validLease, processInstanceId: "not-a-uuid" }],
    ["non-positive lease PID", { ...validLease, pid: 0 }],
    ["unknown lease field", { ...validLease, extra: true }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseLease(value)).toThrow(LoopValidationError);
  });

  it.each([
    ["short occurrence token", { ...validBarrier, occurrenceToken: "a".repeat(15) }],
    ["uppercase occurrence token", { ...validBarrier, occurrenceToken: "A".repeat(16) }],
    ["invalid prompt hash", { ...validBarrier, envelopedPromptSha256: "x".repeat(64) }],
    ["invalid barrier UUID", { ...validBarrier, processInstanceId: "not-a-uuid" }],
    ["pending with start timestamp", { ...validBarrier, startedAt: validBarrier.createdAt }],
    ["running without start timestamp", { ...validBarrier, state: "running" }],
    ["unknown barrier field", { ...validBarrier, extra: true }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseBarrier(value)).toThrow(LoopValidationError);
  });
});

describe("cryptographic identifiers", () => {
  it("creates lowercase identifiers and avoids existing job IDs", () => {
    const first = newJobId(new Set());
    const second = newJobId(new Set([first]));
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(second).toMatch(/^[0-9a-f]{8}$/);
    expect(second).not.toBe(first);
    expect(newToken(16)).toMatch(/^[0-9a-f]{32}$/);
    expect(newToken(8)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("creates lowercase SHA-256 hashes", () => {
    expect(sha256Hex("pi-loop")).toBe(
      "c15b26be653185a4b709cb7a47b3a55c976aa24df69d2705091e9d30453f492d",
    );
  });
});
