import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnDemandLeader } from "../../src/coordination/leader.js";
import { SessionStateStore } from "../../src/coordination/state-store.js";
import type { SchedulerJob } from "../../src/domain/types.js";
import {
  buildSelfPacedPrompt,
  type ActiveScheduledRun,
  scheduleWakeup,
} from "../../src/loop/controller.js";
import { FileTaskRepository } from "../../src/repositories/file.js";
import { MemoryTaskRepository } from "../../src/repositories/memory.js";
import { advanceJob, resumeJob } from "../../src/scheduler/advance.js";
import { SchedulerEngine } from "../../src/scheduler/engine.js";
import { FakeClock, FakeDispatch } from "../helpers/fakes.js";
import { readTaskFile } from "../helpers/fs.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

function wakeupJob(changes: Partial<SchedulerJob> = {}): SchedulerJob {
  return {
    id: "00000001",
    sessionId: "session-1",
    sessionFile: null,
    kind: "wakeup",
    promptMode: "maintenance",
    prompt: "",
    createdAt: 100,
    expiresAt: 10_000_000,
    nextScheduledAt: 1_000,
    nextRunAt: 1_000,
    lastRunAt: 1_000,
    runCount: 1,
    jitterMs: 0,
    state: "awaiting_decision",
    iterationStartedAt: 1_000,
    lastError: null,
    cron: null,
    recurring: true,
    wakeupReason: null,
    fallbackCount: 0,
    durable: false,
    ...changes,
  };
}

async function activeRun(changes: Partial<ActiveScheduledRun> = {}) {
  const repository = new MemoryTaskRepository(advanceJob);
  await repository.create(wakeupJob());
  const rescan = vi.fn(async () => undefined);
  const active: ActiveScheduledRun = {
    jobId: "00000001",
    iterationStartedAt: 1_000,
    repository,
    now: () => 2_000,
    rescan,
    ...changes,
  };
  return { active, repository, rescan };
}

describe("ScheduleWakeup controller", () => {
  it.each([60, 3_600])("accepts the inclusive integer delay boundary %i", async (delaySeconds) => {
    const run = await activeRun();

    const result = await scheduleWakeup({ delaySeconds }, run.active);

    expect(result).toEqual({
      decision: "scheduled",
      jobId: "00000001",
      delaySeconds,
      nextRunAt: 2_000 + delaySeconds * 1_000,
      promptReplaced: false,
      reason: null,
      alreadyRecorded: false,
    });
    expect(await run.repository.get("00000001")).toMatchObject({
      state: "scheduled",
      iterationStartedAt: null,
      nextScheduledAt: 2_000 + delaySeconds * 1_000,
      nextRunAt: 2_000 + delaySeconds * 1_000,
      fallbackCount: 0,
    });
    expect(run.rescan).toHaveBeenCalledOnce();
  });

  it.each([
    [{}, "exactly one"],
    [{ stop: false }, "stop must be true"],
    [{ stop: true, delaySeconds: 60 }, "exactly one"],
    [{ stop: true, prompt: "next" }, "prompt requires"],
    [{ delaySeconds: 59 }, "60 through 3600"],
    [{ delaySeconds: 3_601 }, "60 through 3600"],
    [{ delaySeconds: 60.5 }, "integer"],
    [{ delaySeconds: 60, reason: "é".repeat(1_001) }, "2,000 UTF-8 bytes"],
  ] as const)("rejects invalid decision %#", async (input, message) => {
    const run = await activeRun();
    await expect(scheduleWakeup(input, run.active)).rejects.toThrow(message);
    expect(await run.repository.get("00000001")).toMatchObject({ state: "awaiting_decision" });
    expect(run.rescan).not.toHaveBeenCalled();
  });

  it("accepts a bounded non-executable reason and rejects fields outside the schema", async () => {
    const run = await activeRun();
    const reason = "é".repeat(1_000);
    await expect(scheduleWakeup({ delaySeconds: 60, reason }, run.active)).resolves.toMatchObject({
      reason,
    });
    expect(await run.repository.get("00000001")).toMatchObject({ wakeupReason: reason });

    const unknown = await activeRun();
    await expect(
      scheduleWakeup(
        { delaySeconds: 60, note: "not in the tool schema" } as Parameters<
          typeof scheduleWakeup
        >[0],
        unknown.active,
      ),
    ).rejects.toThrow("unknown field note");
  });

  it("is valid only for the matching awaiting self-paced iteration", async () => {
    const wrongIteration = await activeRun({ iterationStartedAt: 999 });
    await expect(scheduleWakeup({ delaySeconds: 60 }, wrongIteration.active)).rejects.toThrow(
      "matching active self-paced",
    );

    const wrongKind = await activeRun();
    await wrongKind.repository.update("00000001", (job) => ({
      ...job,
      kind: "cron",
      cron: "* * * * *",
      iterationStartedAt: null,
      state: "scheduled",
    }));
    await expect(scheduleWakeup({ delaySeconds: 60 }, wrongKind.active)).rejects.toThrow(
      "matching active self-paced",
    );
  });

  it("deletes on stop and returns the first concurrent decision on repeats", async () => {
    const stopped = await activeRun();
    expect(await scheduleWakeup({ stop: true, reason: "complete" }, stopped.active)).toEqual({
      decision: "stopped",
      jobId: "00000001",
      reason: "complete",
      alreadyRecorded: false,
    });
    expect(await stopped.repository.get("00000001")).toBeUndefined();
    expect(stopped.rescan).toHaveBeenCalledOnce();

    const scheduled = await activeRun();
    const [first, repeated] = await Promise.all([
      scheduleWakeup({ delaySeconds: 60 }, scheduled.active),
      scheduleWakeup({ stop: true }, scheduled.active),
    ]);
    expect(first).toMatchObject({ decision: "scheduled", alreadyRecorded: false });
    expect(repeated).toEqual({ ...first, alreadyRecorded: true });
    expect(await scheduled.repository.get("00000001")).toMatchObject({
      state: "scheduled",
      nextRunAt: 62_000,
    });
  });

  it("shares first-decision authority across equivalent durable active-run contexts", async () => {
    const root = await realpath(tmpdir());
    const projectDir = await mkdtemp(join(root, "pi-loop-controller-"));
    cleanups.push(() => rm(projectDir, { recursive: true, force: true }));
    const sessionFile = join(projectDir, "session.jsonl");
    const repository = new FileTaskRepository({
      projectDir,
      sessionId: "session-1",
      sessionFile,
      advance: advanceJob,
      now: () => 2_000,
      sleep: async () => undefined,
      processStartedAt: 0,
    });
    await repository.create(wakeupJob({ durable: true, sessionFile }));
    const firstRescan = vi.fn(async () => undefined);
    const repeatedRescan = vi.fn(async () => undefined);
    const firstContext: ActiveScheduledRun = {
      jobId: "00000001",
      iterationStartedAt: 1_000,
      repository,
      now: () => 2_000,
      rescan: firstRescan,
    };
    const equivalentContext: ActiveScheduledRun = {
      jobId: "00000001",
      iterationStartedAt: 1_000,
      repository,
      now: () => 9_000,
      rescan: repeatedRescan,
    };
    const primary = join(projectDir, ".pi", "scheduled_tasks.json");

    const first = await scheduleWakeup({ delaySeconds: 60 }, firstContext);
    expect((await readTaskFile(primary)).revision).toBe(2);
    const update = vi.spyOn(repository, "update");
    const repeated = await scheduleWakeup({ stop: true }, equivalentContext);

    expect(repeated).toEqual({ ...first, alreadyRecorded: true });
    expect(update).not.toHaveBeenCalled();
    expect((await readTaskFile(primary)).revision).toBe(2);
    expect(firstRescan).toHaveBeenCalledOnce();
    expect(repeatedRescan).not.toHaveBeenCalled();
  });

  it("switches a prompt replacement to inline and enforces its byte cap", async () => {
    const run = await activeRun();
    const result = await scheduleWakeup(
      { delaySeconds: 90, prompt: "Inspect the new deployment" },
      run.active,
    );

    expect(result).toMatchObject({ promptReplaced: true });
    expect(await run.repository.get("00000001")).toMatchObject({
      promptMode: "inline",
      prompt: "Inspect the new deployment",
      wakeupReason: null,
    });

    const oversized = await activeRun();
    await expect(
      scheduleWakeup({ delaySeconds: 60, prompt: "é".repeat(12_501) }, oversized.active),
    ).rejects.toThrow("25,000 UTF-8 bytes");
  });
});

describe("self-paced advancement and omission fallback", () => {
  it("claims into awaiting_decision with the iteration start", () => {
    const result = advanceJob(
      wakeupJob({ state: "scheduled", iterationStartedAt: null, runCount: 0, lastRunAt: null }),
      5_000,
    );
    expect(result.persistedJob).toMatchObject({
      state: "awaiting_decision",
      iterationStartedAt: 5_000,
      lastRunAt: 5_000,
      runCount: 1,
    });
  });

  it("uses the exact first omission fallback and terminates on the second omission", () => {
    const first = resumeJob(wakeupJob({ iterationStartedAt: 123_456 }), 2_000_000);
    expect(first.persistedJob).toMatchObject({
      state: "scheduled",
      iterationStartedAt: null,
      nextScheduledAt: 1_323_456,
      nextRunAt: 1_323_456,
      fallbackCount: 1,
    });
    expect(
      resumeJob(wakeupJob({ iterationStartedAt: 123_456, fallbackCount: 1 }), 200_000).persistedJob,
    ).toBeNull();
  });

  it("evaluates expiry before fallback and represents any number of missed wakeups once", async () => {
    expect(
      resumeJob(wakeupJob({ expiresAt: 2_000, iterationStartedAt: 1_000 }), 2_000).persistedJob,
    ).toBeNull();

    const repository = new MemoryTaskRepository(advanceJob);
    const overdue = resumeJob(wakeupJob({ iterationStartedAt: 100 }), 2_000_000).persistedJob;
    if (overdue === null) throw new Error("expected fallback");
    await repository.create(overdue);
    const snapshot = await repository.get("00000001");
    if (snapshot === undefined) throw new Error("expected wakeup");
    const claim = await repository.claimDue(5_000_000, snapshot.id, snapshot);
    expect(claim?.claimedJob).toMatchObject({ runCount: 2, state: "awaiting_decision" });
    expect((await repository.list()).filter((job) => job.id === snapshot.id)).toHaveLength(1);
  });

  it("keeps an unconfirmed dispatch awaiting while the barrier is quarantined", async () => {
    const root = await realpath(tmpdir());
    const agentDir = await mkdtemp(join(root, "pi-loop-dynamic-"));
    cleanups.push(() => rm(agentDir, { recursive: true, force: true }));
    const clock = new FakeClock(1_000);
    const repository = new MemoryTaskRepository(advanceJob);
    await repository.create(
      wakeupJob({ state: "scheduled", iterationStartedAt: null, lastRunAt: null, runCount: 0 }),
    );
    const store = new SessionStateStore({
      agentDir,
      sessionId: "session-1",
      sessionFile: null,
      now: () => clock.now(),
      sleep: async () => undefined,
      processStartedAt: 0,
    });
    const leader = new OnDemandLeader({
      store,
      owner: {
        processInstanceId: "11111111-1111-4111-8111-111111111111",
        pid: process.pid,
      },
      now: () => clock.now(),
    });
    const engine = new SchedulerEngine({
      repositories: [repository],
      store,
      leader,
      dispatch: new FakeDispatch(),
      isIdle: () => true,
      clock,
      occurrenceToken: () => "0000000000000001",
    });

    await engine.start();
    expect(await repository.get("00000001")).toMatchObject({
      state: "awaiting_decision",
      iterationStartedAt: 1_000,
    });
    clock.setNow(6_000);
    await engine.rescan();
    expect(engine.status()).toMatchObject({ state: "paused", unconfirmedDispatch: true });
    expect(await repository.get("00000001")).toMatchObject({
      state: "awaiting_decision",
      fallbackCount: 0,
    });
    await engine.stop();
  });
});

describe("one-turn controller prompt", () => {
  it("adds current-turn instructions naming the exact ScheduleWakeup schema", () => {
    const prompt = buildSelfPacedPrompt("Review CI failures.", "00000001");
    expect(prompt).toContain("Review CI failures.");
    expect(prompt).toContain("only to this model turn");
    expect(prompt).toContain("ScheduleWakeup");
    expect(prompt).toContain(
      "{ delaySeconds?: number; reason?: string; prompt?: string; stop?: boolean }",
    );
    expect(prompt).toContain("integer from 60 through 3600");
    expect(prompt).toContain("{ stop: true }");
    expect(prompt).toContain("00000001");
  });
});
