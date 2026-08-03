import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnDemandLeader } from "../../src/coordination/leader.js";
import { SessionStateStore, type ProcessIdentity } from "../../src/coordination/state-store.js";
import type { SchedulerJob } from "../../src/domain/types.js";
import { FileTaskRepository } from "../../src/repositories/file.js";
import { MemoryTaskRepository } from "../../src/repositories/memory.js";
import { advanceJob, resumeJob } from "../../src/scheduler/advance.js";
import { SchedulerEngine, type SchedulerEngineOptions } from "../../src/scheduler/engine.js";
import { FakeClock, FakeDispatch } from "../helpers/fakes.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const owner: ProcessIdentity = {
  processInstanceId: "11111111-1111-4111-8111-111111111111",
  pid: process.pid,
};

function cronJob(id: string, changes: Partial<SchedulerJob> = {}): SchedulerJob {
  return {
    id,
    sessionId: "session-1",
    sessionFile: null,
    kind: "cron",
    promptMode: "inline",
    prompt: `prompt ${id}`,
    createdAt: 100,
    expiresAt: 7 * 24 * 60 * 60 * 1_000,
    nextScheduledAt: 60_000,
    nextRunAt: 60_000,
    lastRunAt: null,
    runCount: 0,
    jitterMs: 0,
    state: "scheduled",
    iterationStartedAt: null,
    lastError: null,
    cron: "* * * * *",
    recurring: true,
    wakeupReason: null,
    fallbackCount: 0,
    durable: false,
    ...changes,
  };
}

function wakeupJob(id: string, changes: Partial<SchedulerJob> = {}): SchedulerJob {
  return cronJob(id, {
    kind: "wakeup",
    cron: null,
    recurring: true,
    jitterMs: 0,
    wakeupReason: "continue",
    ...changes,
  });
}

interface Fixture {
  readonly clock: FakeClock;
  readonly dispatch: FakeDispatch;
  readonly memory: MemoryTaskRepository;
  readonly durable: FileTaskRepository;
  readonly store: SessionStateStore;
  readonly leader: OnDemandLeader;
  readonly engine: SchedulerEngine;
  idle: boolean;
  nextToken: number;
  readonly projectDir: string;
  readonly sessionFile: string;
}

async function fixture(
  changes: Partial<
    Pick<SchedulerEngineOptions, "events"> & {
      now: number;
      dispatch: FakeDispatch;
      persisted: boolean;
    }
  > = {},
): Promise<Fixture> {
  const root = await realpath(tmpdir());
  const path = await mkdtemp(join(root, "pi-loop-scheduler-"));
  cleanups.push(() => rm(path, { recursive: true, force: true }));
  const projectDir = join(path, "project");
  const agentDir = join(path, "agent");
  await Promise.all([
    import("node:fs/promises").then(({ mkdir }) => mkdir(projectDir)),
    import("node:fs/promises").then(({ mkdir }) => mkdir(agentDir)),
  ]);
  const sessionFile = join(path, "session.jsonl");
  const clock = new FakeClock(changes.now ?? 0);
  const dispatch = changes.dispatch ?? new FakeDispatch();
  const memory = new MemoryTaskRepository(advanceJob);
  const durable = new FileTaskRepository({
    projectDir,
    sessionId: "session-1",
    sessionFile,
    advance: advanceJob,
    now: () => clock.now(),
    sleep: async () => undefined,
    pid: process.pid,
    processStartedAt: 1,
  });
  const persisted = changes.persisted ?? false;
  const store = new SessionStateStore({
    agentDir,
    sessionId: "session-1",
    sessionFile: persisted ? sessionFile : null,
    pid: process.pid,
    processStartedAt: 1,
    now: () => clock.now(),
    sleep: async () => undefined,
  });
  const result = {
    clock,
    dispatch,
    memory,
    durable,
    store,
    idle: true,
    nextToken: 0,
    projectDir,
    sessionFile,
  } as Fixture;
  const leader = new OnDemandLeader({ store, owner, now: () => clock.now() });
  const engine = new SchedulerEngine({
    repositories: [memory, durable],
    store,
    leader,
    dispatch,
    clock,
    isIdle: () => result.idle,
    occurrenceToken: () => {
      result.nextToken += 1;
      return result.nextToken.toString(16).padStart(16, "0");
    },
    ...(changes.events === undefined ? {} : { events: changes.events }),
  });
  Object.assign(result, { leader, engine });
  return result;
}

async function settleActive(run: Fixture, envelope = run.dispatch.sent.at(-1)): Promise<void> {
  if (envelope === undefined) throw new Error("expected a dispatched envelope");
  await run.engine.onInput({ source: "extension", text: envelope });
  await run.engine.onBeforeAgentStart(envelope);
  await run.engine.onAgentSettled([{ role: "user", content: envelope }]);
}

async function durableJob(run: Fixture, job: SchedulerJob): Promise<void> {
  await run.durable.create({ ...job, durable: true, sessionFile: run.sessionFile });
}

describe("pure scheduler advancement", () => {
  it("coalesces recurrence from the captured claim time without completion drift", () => {
    const result = advanceJob(cronJob("00000001"), 150_000);
    expect(result.claimedJob).toMatchObject({ lastRunAt: 150_000, runCount: 1 });
    expect(result.persistedJob).toMatchObject({
      nextScheduledAt: 180_000,
      lastRunAt: 150_000,
      runCount: 1,
    });
    expect((result.persistedJob?.nextRunAt ?? 0) - 180_000).toBe(result.persistedJob?.jitterMs);
    expect(result.dispatchPromptMode).toBe("inline");
  });

  it("removes one-shots and turns recurring expiry into one final non-jittered fire", () => {
    const oneShot = advanceJob(cronJob("00000001", { recurring: false }), 60_000);
    expect(oneShot.persistedJob).toBeNull();

    const expired = advanceJob(
      cronJob("00000002", {
        expiresAt: 59_999,
        nextScheduledAt: 120_000,
        nextRunAt: 120_010,
        jitterMs: 10,
      }),
      60_000,
    );
    expect(expired.persistedJob).toBeNull();
    expect(expired.claimedJob).toMatchObject({
      nextScheduledAt: 60_000,
      nextRunAt: 60_000,
      jitterMs: 0,
      runCount: 1,
    });
  });

  it("claims wakeups into awaiting-decision before dispatch", () => {
    const result = advanceJob(wakeupJob("00000001"), 70_000);
    expect(result.persistedJob).toMatchObject({
      state: "awaiting_decision",
      iterationStartedAt: 70_000,
      lastRunAt: 70_000,
      runCount: 1,
    });
  });

  it("evaluates resume expiry before fallback and enforces catch-up bounds", () => {
    expect(
      resumeJob(
        wakeupJob("00000001", {
          expiresAt: 100,
          state: "awaiting_decision",
          iterationStartedAt: 50,
        }),
        100,
      ).persistedJob,
    ).toBeNull();

    const fallback = resumeJob(
      wakeupJob("00000002", {
        expiresAt: 2_000_000,
        state: "awaiting_decision",
        iterationStartedAt: 100,
      }),
      1_500_000,
    ).persistedJob;
    expect(fallback).toMatchObject({
      state: "scheduled",
      iterationStartedAt: null,
      fallbackCount: 1,
      nextScheduledAt: 1_200_100,
      nextRunAt: 1_200_100,
    });

    expect(
      resumeJob(
        wakeupJob("00000003", {
          expiresAt: 2_000_000,
          state: "awaiting_decision",
          iterationStartedAt: 100,
          fallbackCount: 1,
        }),
        200,
      ).persistedJob,
    ).toBeNull();

    const oneShot = cronJob("00000004", {
      recurring: false,
      expiresAt: 1_000,
      nextScheduledAt: 0,
      nextRunAt: 0,
    });
    expect(resumeJob(oneShot, 1_000).persistedJob).not.toBeNull();
    expect(resumeJob(oneShot, 1_001).persistedJob).toBeNull();
  });
});

describe("SchedulerEngine timing and dispatch", () => {
  it("maintains one cancellable nearest timer capped at one second and revalidates wall time", async () => {
    const run = await fixture();
    await run.memory.create(cronJob("00000001", { nextScheduledAt: 500, nextRunAt: 500 }));
    await run.engine.start();
    expect(run.clock.pendingTimers).toEqual([{ id: 1, dueAt: 500 }]);

    run.clock.setNow(100);
    expect(run.clock.fireNext({ advance: false })).toBe(true);
    await run.engine.rescan();
    expect(run.dispatch.sent).toEqual([]);
    expect(run.clock.pendingTimers).toHaveLength(1);
    expect(run.clock.pendingTimers[0]?.dueAt).toBe(500);

    await run.engine.stop();
    expect(run.clock.pendingTimers).toHaveLength(0);
  });

  it("gates on idle, orders ties by due/creation/ID, and runs simultaneous jobs sequentially", async () => {
    const run = await fixture({ now: 1_000 });
    run.idle = false;
    await Promise.all([
      run.memory.create(
        cronJob("00000003", { createdAt: 200, nextScheduledAt: 500, nextRunAt: 500 }),
      ),
      run.memory.create(
        cronJob("00000002", { createdAt: 100, nextScheduledAt: 500, nextRunAt: 500 }),
      ),
      run.memory.create(
        cronJob("00000001", { createdAt: 100, nextScheduledAt: 500, nextRunAt: 500 }),
      ),
    ]);
    await run.engine.start();
    expect(run.dispatch.sent).toEqual([]);
    expect(await run.store.readBarrier()).toBeUndefined();

    run.idle = true;
    await run.engine.rescan();
    expect(run.dispatch.sent).toHaveLength(1);
    expect(run.dispatch.sent[0]).toContain("task 00000001");
    await run.engine.rescan();
    expect(run.dispatch.sent).toHaveLength(1);

    await settleActive(run);
    expect(run.dispatch.sent).toHaveLength(2);
    expect(run.dispatch.sent[1]).toContain("task 00000002");
    await settleActive(run);
    expect(run.dispatch.sent[2]).toContain("task 00000003");
  });

  it("persists one barrier and claims before sending the exact envelope on memory and durable paths", async () => {
    const run = await fixture({ now: 1_000, persisted: true });
    await run.memory.create(
      cronJob("00000001", {
        prompt: "memory prompt",
        recurring: false,
        nextScheduledAt: 1_000,
        nextRunAt: 1_000,
      }),
    );
    await durableJob(
      run,
      cronJob("00000002", {
        prompt: "durable prompt",
        recurring: false,
        nextScheduledAt: 1_000,
        nextRunAt: 1_000,
      }),
    );
    const events: string[] = [];
    const originalBarrier = run.store.createBarrier.bind(run.store);
    vi.spyOn(run.store, "createBarrier").mockImplementation(async (...arguments_) => {
      const result = await originalBarrier(...arguments_);
      events.push("barrier");
      return result;
    });
    const originalClaim = run.memory.claimDue.bind(run.memory);
    vi.spyOn(run.memory, "claimDue").mockImplementation(async (...arguments_) => {
      const result = await originalClaim(...arguments_);
      events.push("claim");
      return result;
    });
    run.dispatch.onSend = () => {
      events.push("send");
      expect(events).toEqual(["barrier", "claim", "send"]);
      run.dispatch.onSend = undefined;
    };

    await run.engine.start();
    expect(run.dispatch.sent).toEqual([
      "[pi-loop task 00000001 occurrence 0000000000000001]\nmemory prompt",
    ]);
    expect(await run.memory.get("00000001")).toBeUndefined();
    expect(await run.store.readBarrier()).toMatchObject({ taskId: "00000001", state: "pending" });

    await settleActive(run);
    expect(run.dispatch.sent[1]).toBe(
      "[pi-loop task 00000002 occurrence 0000000000000002]\ndurable prompt",
    );
    expect(await run.durable.get("00000002")).toBeUndefined();
  });

  it.each([
    ["memory", "cancellation"],
    ["memory", "replacement"],
    ["durable", "cancellation"],
    ["durable", "replacement"],
  ] as const)(
    "does not claim a %s job after an atomic %s race",
    async (repositoryKind, mutationKind) => {
      const run = await fixture({ now: 1_000, persisted: true });
      const repository = repositoryKind === "memory" ? run.memory : run.durable;
      const scheduled = cronJob("00000001", {
        prompt: "listed prompt",
        recurring: false,
        nextScheduledAt: 1_000,
        nextRunAt: 1_000,
      });
      if (repositoryKind === "memory") await repository.create(scheduled);
      else await durableJob(run, scheduled);

      const originalBarrier = run.store.createBarrier.bind(run.store);
      vi.spyOn(run.store, "createBarrier").mockImplementation(async (...arguments_) => {
        const barrier = await originalBarrier(...arguments_);
        if (mutationKind === "cancellation") {
          await repository.delete("00000001");
        } else {
          await repository.update("00000001", (current) => ({
            ...current,
            prompt: "replacement prompt",
          }));
        }
        return barrier;
      });

      await run.engine.start();

      expect(run.dispatch.sent).toEqual([]);
      expect(await run.store.readBarrier()).toBeUndefined();
      expect(run.clock.pendingTimers).toHaveLength(1);
      if (mutationKind === "cancellation") {
        expect(await repository.get("00000001")).toBeUndefined();
      } else {
        expect(await repository.get("00000001")).toMatchObject({
          prompt: "replacement prompt",
          runCount: 0,
        });
      }
      await run.engine.stop();
    },
  );

  it("requires extension input and the exact before-start envelope, then clears only its settled run", async () => {
    const run = await fixture({ now: 1_000 });
    await run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 }));
    await run.engine.start();
    const envelope = run.dispatch.sent[0] as string;

    await run.engine.onInput({ source: "interactive", text: envelope });
    await run.engine.onBeforeAgentStart(envelope);
    expect(await run.store.readBarrier()).toMatchObject({ state: "pending" });
    await run.engine.onInput({ source: "extension", text: `${envelope}!` });
    await run.engine.onBeforeAgentStart(`${envelope}!`);
    expect(await run.store.readBarrier()).toMatchObject({ state: "pending" });

    await run.engine.onInput({ source: "extension", text: envelope });
    await run.engine.onBeforeAgentStart(envelope);
    expect(await run.store.readBarrier()).toMatchObject({ state: "running" });
    await run.engine.onAgentSettled([{ role: "user", content: "another run" }]);
    expect(await run.store.readBarrier()).toMatchObject({ state: "running" });
    expect(run.dispatch.sent).toHaveLength(1);

    await run.engine.onAgentSettled([{ role: "user", content: envelope }]);
    expect(await run.store.readBarrier()).toBeUndefined();
  });

  it("consumes a synchronous send throw without retry and quarantines at exactly five seconds", async () => {
    const dispatch = new FakeDispatch();
    dispatch.onSend = () => {
      throw new Error("stale runtime");
    };
    const run = await fixture({ now: 1_000, dispatch });
    await run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 }));
    await run.engine.start();
    expect(await run.memory.get("00000001")).toBeUndefined();
    expect(run.dispatch.sent).toHaveLength(1);
    expect(run.engine.status()).toMatchObject({ state: "pending", unconfirmedDispatch: false });

    run.clock.advanceBy(4_999);
    await run.engine.rescan();
    expect(run.engine.status()).toMatchObject({ state: "pending", unconfirmedDispatch: false });
    run.clock.advanceBy(1);
    await run.engine.rescan();
    expect(run.engine.status()).toMatchObject({ state: "paused", unconfirmedDispatch: true });
    expect(run.dispatch.sent).toHaveLength(1);
  });

  it("accepts positive late correlation after quarantine and resumes queued work", async () => {
    const run = await fixture({ now: 1_000 });
    await Promise.all([
      run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 })),
      run.memory.create(cronJob("00000002", { recurring: false, nextRunAt: 1_000 })),
    ]);
    await run.engine.start();
    const envelope = run.dispatch.sent[0] as string;
    run.clock.advanceBy(5_000);
    await run.engine.rescan();
    expect(run.engine.status().unconfirmedDispatch).toBe(true);

    await run.engine.onInput({ source: "extension", text: envelope });
    await run.engine.onBeforeAgentStart(envelope);
    expect(run.engine.status()).toMatchObject({ state: "running", unconfirmedDispatch: false });
    await run.engine.onAgentSettled([{ role: "user", content: envelope }]);
    expect(run.dispatch.sent).toHaveLength(2);
  });

  it("pauses scheduler-wide on repository errors and retries only on explicit rescan", async () => {
    const run = await fixture();
    const list = vi.spyOn(run.memory, "list").mockRejectedValueOnce(new Error("storage failed"));
    await run.engine.start();
    expect(run.engine.status()).toMatchObject({ state: "paused", lastError: "storage failed" });
    expect(run.clock.pendingTimers).toHaveLength(0);

    await run.engine.rescan();
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(run.engine.status().state).toBe("idle");
    expect(run.clock.pendingTimers).toHaveLength(1);
  });

  it("invalidates stale timers and in-flight work when stopped", async () => {
    const run = await fixture();
    await run.memory.create(cronJob("00000001", { nextScheduledAt: 500, nextRunAt: 500 }));
    await run.engine.start();
    const staleTimer = run.clock.pendingTimers[0];
    await run.engine.stop();
    run.clock.setNow(staleTimer?.dueAt ?? 500);
    expect(run.clock.fireNext()).toBe(false);
    await run.engine.onInput({ source: "extension", text: "stale" });
    await run.engine.rescan();
    expect(run.dispatch.sent).toEqual([]);
    expect(run.engine.status().state).toBe("stopped");
  });

  it("discards a claimed envelope when leadership is lost before send", async () => {
    const run = await fixture({ now: 1_000, persisted: true });
    await run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 }));
    const originalUpdate = run.leader.update.bind(run.leader);
    let updates = 0;
    vi.spyOn(run.leader, "update").mockImplementation(async (...arguments_) => {
      updates += 1;
      if (updates === 2) {
        await run.leader.release();
        return false;
      }
      return originalUpdate(...arguments_);
    });

    await run.engine.start();

    expect(await run.memory.get("00000001")).toBeUndefined();
    expect(run.dispatch.sent).toEqual([]);
    expect(await run.store.readBarrier()).toBeUndefined();
    expect(run.engine.status()).toMatchObject({
      state: "idle",
      activeTaskId: null,
      unconfirmedDispatch: false,
    });
    expect(run.clock.pendingTimers).toHaveLength(1);
    await run.engine.stop();
  });

  it("monitors an owned never-sent barrier when leadership-loss cleanup cannot be confirmed", async () => {
    const run = await fixture({ now: 1_000, persisted: true });
    await run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 }));
    const originalUpdate = run.leader.update.bind(run.leader);
    let updates = 0;
    vi.spyOn(run.leader, "update").mockImplementation(async (...arguments_) => {
      updates += 1;
      if (updates === 2) {
        await run.leader.release();
        return false;
      }
      return originalUpdate(...arguments_);
    });
    vi.spyOn(run.leader, "clearUndispatchedBarrier").mockRejectedValue(
      new Error("barrier cleanup failed"),
    );

    await run.engine.start();

    expect(run.dispatch.sent).toEqual([]);
    expect(await run.store.readBarrier()).toMatchObject({ taskId: "00000001", state: "pending" });
    expect(run.engine.status()).toMatchObject({
      state: "pending",
      activeTaskId: "00000001",
      unconfirmedDispatch: false,
      lastError: "barrier cleanup failed",
    });
    expect(run.clock.pendingTimers).toHaveLength(1);

    run.clock.advanceBy(5_000);
    await run.engine.rescan();
    expect(run.engine.status()).toMatchObject({ state: "paused", unconfirmedDispatch: true });
    expect(run.dispatch.sent).toEqual([]);
    await run.engine.stop();
  });

  it("discards a claimed envelope when stop wins an in-flight claim race", async () => {
    const run = await fixture({ now: 1_000 });
    await run.memory.create(cronJob("00000001", { recurring: false, nextRunAt: 1_000 }));
    const originalClaim = run.memory.claimDue.bind(run.memory);
    let enterClaim: (() => void) | undefined;
    let releaseClaim: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enterClaim = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    vi.spyOn(run.memory, "claimDue").mockImplementation(async (...arguments_) => {
      enterClaim?.();
      await released;
      return originalClaim(...arguments_);
    });

    const starting = run.engine.start();
    await entered;
    const stopping = run.engine.stop();
    releaseClaim?.();
    await Promise.all([starting, stopping]);

    expect(await run.memory.get("00000001")).toBeUndefined();
    expect(run.dispatch.sent).toEqual([]);
    expect(await run.store.readBarrier()).toMatchObject({ taskId: "00000001", state: "pending" });
    expect(run.engine.status().state).toBe("stopped");
  });
});

describe("SchedulerEngine resume and expiry", () => {
  it("skips unexpired missed durable recurrence but catches up an eligible one-shot", async () => {
    const run = await fixture({ now: 150_000, persisted: true });
    await durableJob(
      run,
      cronJob("00000001", {
        nextScheduledAt: 60_000,
        nextRunAt: 60_000,
      }),
    );
    await durableJob(
      run,
      cronJob("00000002", {
        recurring: false,
        nextScheduledAt: 60_000,
        nextRunAt: 60_000,
        expiresAt: 60_000 + 7 * 24 * 60 * 60 * 1_000,
      }),
    );
    await run.engine.start();

    expect(run.dispatch.sent[0]).toContain("task 00000002");
    expect(await run.durable.get("00000001")).toMatchObject({ nextScheduledAt: 180_000 });
  });

  it("deletes expired wakeups before fallback and restores an overdue first fallback", async () => {
    const run = await fixture({ now: 1_500_000, persisted: true });
    await durableJob(
      run,
      wakeupJob("00000001", {
        expiresAt: 1_500_000,
        state: "awaiting_decision",
        iterationStartedAt: 100,
      }),
    );
    await durableJob(
      run,
      wakeupJob("00000002", {
        expiresAt: 2_000_000,
        state: "awaiting_decision",
        iterationStartedAt: 100,
      }),
    );
    await run.engine.start();

    expect(await run.durable.get("00000001")).toBeUndefined();
    expect(run.dispatch.sent[0]).toContain("task 00000002");
    expect(await run.durable.get("00000002")).toMatchObject({
      state: "awaiting_decision",
      fallbackCount: 1,
      runCount: 1,
    });
  });

  it("claims a recurring expiry as one immediate final fire even before its next jittered run", async () => {
    const run = await fixture({ now: 100_000, persisted: true });
    await durableJob(
      run,
      cronJob("00000001", {
        expiresAt: 100_000,
        nextScheduledAt: 120_000,
        nextRunAt: 120_500,
        jitterMs: 500,
      }),
    );
    await run.engine.start();

    expect(run.dispatch.sent).toHaveLength(1);
    expect(await run.durable.get("00000001")).toBeUndefined();
  });

  it("deletes an expired restored wakeup even while its dispatch barrier stays unresolved", async () => {
    const first = await fixture({ now: 1_000, persisted: true });
    await durableJob(
      first,
      wakeupJob("00000001", {
        expiresAt: 2_000,
        nextScheduledAt: 1_000,
        nextRunAt: 1_000,
      }),
    );
    await first.engine.start();
    await first.engine.stop();
    first.clock.setNow(2_000);

    const reloaded = new SchedulerEngine({
      repositories: [new MemoryTaskRepository(advanceJob), first.durable],
      store: first.store,
      leader: new OnDemandLeader({ store: first.store, owner, now: () => first.clock.now() }),
      dispatch: first.dispatch,
      clock: first.clock,
      isIdle: () => true,
      occurrenceToken: () => "f".repeat(16),
    });
    await reloaded.start();

    expect(await first.durable.get("00000001")).toBeUndefined();
    expect(await first.store.readBarrier()).toMatchObject({ taskId: "00000001" });
    expect(first.dispatch.sent).toHaveLength(1);
    await reloaded.stop();
  });

  it("correlates input-before-reload with start-after-reload before applying wakeup fallback", async () => {
    const first = await fixture({ now: 1_000, persisted: true });
    await durableJob(first, wakeupJob("00000001", { nextScheduledAt: 1_000, nextRunAt: 1_000 }));
    await first.engine.start();
    expect(await first.durable.get("00000001")).toMatchObject({ state: "awaiting_decision" });
    const envelope = first.dispatch.sent[0] as string;
    await first.engine.onInput({ source: "extension", text: envelope });
    await first.engine.stop();

    const reloadedClock = first.clock;
    const reloadedLeader = new OnDemandLeader({
      store: first.store,
      owner,
      now: () => reloadedClock.now(),
    });
    const reloaded = new SchedulerEngine({
      repositories: [new MemoryTaskRepository(advanceJob), first.durable],
      store: first.store,
      leader: reloadedLeader,
      dispatch: first.dispatch,
      clock: reloadedClock,
      isIdle: () => true,
      occurrenceToken: () => "f".repeat(16),
    });
    await reloaded.start();

    expect(await first.durable.get("00000001")).toMatchObject({
      state: "awaiting_decision",
      fallbackCount: 0,
    });
    expect(first.dispatch.sent).toHaveLength(1);

    await reloaded.onBeforeAgentStart(`${envelope}!`);
    expect(await first.store.readBarrier()).toMatchObject({ state: "pending" });
    await reloaded.onBeforeAgentStart(envelope);
    expect(await first.store.readBarrier()).toMatchObject({ state: "running" });
    await reloaded.onAgentSettled([{ role: "user", content: envelope }]);
    expect(await first.store.readBarrier()).toBeUndefined();
    expect(await first.durable.get("00000001")).toMatchObject({
      state: "scheduled",
      fallbackCount: 1,
      nextScheduledAt: 1_201_000,
    });
    await reloaded.stop();
  });
});
