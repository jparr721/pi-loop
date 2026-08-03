import { describe, expect, it, vi } from "vitest";
import { CompositeTaskRepository } from "../../src/repositories/composite.js";
import {
  RepositoryConflictError,
  RepositoryCorruptionError,
  RepositoryLimitError,
  type AdvanceJob,
} from "../../src/repositories/contracts.js";
import { MemoryTaskRepository } from "../../src/repositories/memory.js";
import type { SchedulerJob } from "../../src/domain/types.js";

function job(id: string, changes: Partial<SchedulerJob> = {}): SchedulerJob {
  return {
    id,
    sessionId: "session-1",
    sessionFile: null,
    kind: "cron",
    promptMode: "inline",
    prompt: "Run the task",
    createdAt: 100,
    expiresAt: 10_000,
    nextScheduledAt: 1_000,
    nextRunAt: 1_000,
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

const removeAfterClaim: AdvanceJob = (current) => ({
  claimedJob: { ...current, runCount: current.runCount + 1 },
  persistedJob: null,
  dispatchPromptMode: current.promptMode,
});

function repository(advance: AdvanceJob = removeAfterClaim): MemoryTaskRepository {
  return new MemoryTaskRepository(advance);
}

describe("MemoryTaskRepository", () => {
  it("clones on create, get, list, update, and claim boundaries", async () => {
    const advance: AdvanceJob = (current) => {
      current.prompt = "mutated inside advance";
      return {
        claimedJob: current,
        persistedJob: { ...current, prompt: "persisted", nextRunAt: 2_000 },
        dispatchPromptMode: current.promptMode,
      };
    };
    const store = repository(advance);
    const input = job("00000001");
    await store.create(input);
    input.prompt = "mutated after create";

    const first = await store.get(input.id);
    expect(first?.prompt).toBe("Run the task");
    if (first) first.prompt = "mutated after get";
    expect((await store.get(input.id))?.prompt).toBe("Run the task");

    const listed = await store.list();
    const listedJob = listed[0];
    expect(listedJob).toBeDefined();
    if (listedJob) listedJob.prompt = "mutated after list";
    expect((await store.get(input.id))?.prompt).toBe("Run the task");

    await expect(
      store.update(input.id, (current) => {
        current.prompt = "mutated by throwing update";
        throw new Error("update failed");
      }),
    ).rejects.toThrow("update failed");
    expect((await store.get(input.id))?.prompt).toBe("Run the task");

    const updated = await store.update(input.id, (current) => {
      current.prompt = "mutated update input";
      return { ...current, prompt: "updated" };
    });
    if (updated) updated.prompt = "mutated update result";
    expect((await store.get(input.id))?.prompt).toBe("updated");

    const claimSnapshot = await store.get(input.id);
    if (claimSnapshot === undefined) throw new Error("expected claim snapshot");
    const claimed = await store.claimDue(1_000, input.id, claimSnapshot);
    if (claimed) {
      claimed.claimedJob.prompt = "mutated claimed job";
      if (claimed.persistedJob) claimed.persistedJob.prompt = "mutated persisted job";
    }
    expect(await store.get(input.id)).toMatchObject({
      prompt: "persisted",
      nextRunAt: 2_000,
      durable: false,
    });
  });

  it("enforces the 50-job runtime limit under concurrent creates", async () => {
    const store = repository();
    const results = await Promise.allSettled(
      Array.from({ length: 51 }, (_, index) =>
        store.create(job(index.toString(16).padStart(8, "0"))),
      ),
    );

    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(50);
    const rejection = results.find(({ status }) => status === "rejected");
    expect(rejection).toMatchObject({
      status: "rejected",
      reason: expect.any(RepositoryLimitError),
    });
    expect(await store.list()).toHaveLength(50);
  });

  it("rejects duplicate IDs without replacing the existing job", async () => {
    const store = repository();
    await store.create(job("00000001", { prompt: "first" }));

    await expect(store.create(job("00000001", { prompt: "second" }))).rejects.toBeInstanceOf(
      RepositoryConflictError,
    );
    expect((await store.get("00000001"))?.prompt).toBe("first");
  });

  it("updates and deletes atomically, including update-to-delete", async () => {
    const store = repository();
    await store.create(job("00000001"));
    await store.create(job("00000002"));

    expect(await store.update("missing", () => job("ffffffff"))).toBeUndefined();
    expect(await store.update("00000001", () => null)).toBeUndefined();
    expect(await store.get("00000001")).toBeUndefined();
    expect(await store.delete("00000002")).toBe(true);
    expect(await store.delete("00000002")).toBe(false);
  });

  it("lists deterministically by next run, creation time, then ID", async () => {
    const store = repository();
    await Promise.all([
      store.create(job("00000003", { nextScheduledAt: 500, nextRunAt: 500, createdAt: 100 })),
      store.create(job("00000002", { nextScheduledAt: 500, nextRunAt: 500, createdAt: 50 })),
      store.create(job("00000001", { nextScheduledAt: 500, nextRunAt: 500, createdAt: 50 })),
      store.create(job("00000004", { nextScheduledAt: 100, nextRunAt: 100, createdAt: 200 })),
    ]);

    expect((await store.list()).map(({ id }) => id)).toEqual([
      "00000004",
      "00000001",
      "00000002",
      "00000003",
    ]);
  });

  it("claims only due scheduled jobs and applies the transition before resolving", async () => {
    const advance = vi.fn<AdvanceJob>((current, claimTime) => ({
      claimedJob: { ...current, runCount: current.runCount + 1, lastRunAt: claimTime },
      persistedJob: {
        ...current,
        runCount: current.runCount + 1,
        lastRunAt: claimTime,
        nextScheduledAt: claimTime + 60_000,
        nextRunAt: claimTime + 60_000,
      },
      dispatchPromptMode: current.promptMode,
    }));
    const store = repository(advance);
    await store.create(job("00000001"));

    const claimSnapshot = await store.get("00000001");
    if (claimSnapshot === undefined) throw new Error("expected claim snapshot");
    await expect(store.claimDue(999, "00000001", claimSnapshot)).resolves.toBeUndefined();
    const result = await store.claimDue(1_234, "00000001", claimSnapshot);
    expect(result?.claimedJob).toMatchObject({ runCount: 1, lastRunAt: 1_234 });
    expect(await store.get("00000001")).toMatchObject({
      runCount: 1,
      lastRunAt: 1_234,
      nextRunAt: 61_234,
    });
    expect(advance).toHaveBeenCalledTimes(1);

    await store.create(job("00000002", { state: "paused_error", lastError: "bad schedule" }));
    const pausedSnapshot = await store.get("00000002");
    if (pausedSnapshot === undefined) throw new Error("expected paused snapshot");
    await expect(store.claimDue(2_000, "00000002", pausedSnapshot)).resolves.toBeUndefined();
  });

  it("rejects a claim when the atomic record no longer matches its listed snapshot", async () => {
    const advance = vi.fn(removeAfterClaim);
    const store = repository(advance);
    await store.create(job("00000001", { prompt: "listed prompt" }));
    const listed = await store.get("00000001");
    if (listed === undefined) throw new Error("expected listed job");
    await store.update("00000001", (current) => ({ ...current, prompt: "replacement prompt" }));

    await expect(store.claimDue(1_000, "00000001", listed)).resolves.toBeUndefined();
    expect(advance).not.toHaveBeenCalled();
    expect(await store.get("00000001")).toMatchObject({
      prompt: "replacement prompt",
      runCount: 0,
    });
  });

  it("removes one-shots in the claim transaction", async () => {
    const store = repository();
    await store.create(job("00000001", { recurring: false }));

    const claimSnapshot = await store.get("00000001");
    if (claimSnapshot === undefined) throw new Error("expected claim snapshot");
    const claimed = await store.claimDue(1_000, "00000001", claimSnapshot);
    expect(claimed?.claimedJob.id).toBe("00000001");
    expect(await store.get("00000001")).toBeUndefined();
  });

  it("advances recurring jobs from the captured claim time", async () => {
    const observedClaimTimes: number[] = [];
    const store = repository((current, claimTime) => {
      observedClaimTimes.push(claimTime);
      return {
        claimedJob: current,
        persistedJob: {
          ...current,
          nextScheduledAt: claimTime + 1,
          nextRunAt: claimTime + 1,
        },
        dispatchPromptMode: current.promptMode,
      };
    });
    await store.create(job("00000001"));

    const claimSnapshot = await store.get("00000001");
    if (claimSnapshot === undefined) throw new Error("expected claim snapshot");
    await store.claimDue(9_999, "00000001", claimSnapshot);
    expect(observedClaimTimes).toEqual([9_999]);
    expect((await store.get("00000001"))?.nextRunAt).toBe(10_000);
  });
});

describe("CompositeTaskRepository", () => {
  it("merges delegated current-session views, annotates durability, and sorts", async () => {
    const memory = repository();
    const durable = repository();
    await memory.create(job("00000002", { nextScheduledAt: 500, nextRunAt: 500 }));
    await durable.create(
      job("00000001", {
        sessionId: "current-session",
        sessionFile: "/tmp/current.jsonl",
        nextScheduledAt: 500,
        nextRunAt: 500,
      }),
    );
    const durableList = vi.spyOn(durable, "list");
    const composite = new CompositeTaskRepository(memory, durable);

    const result = await composite.list();
    expect(durableList).toHaveBeenCalledWith();
    expect(result.map(({ id, durable: isDurable }) => [id, isDurable])).toEqual([
      ["00000001", true],
      ["00000002", false],
    ]);
    expect((await durable.get("00000001"))?.durable).toBe(false);
  });

  it("routes get and delete to the owning repository", async () => {
    const memory = repository();
    const durable = repository();
    await durable.create(job("00000001"));
    const composite = new CompositeTaskRepository(memory, durable);

    expect(await composite.get("00000001")).toMatchObject({ id: "00000001", durable: true });
    expect(await composite.delete("00000001")).toBe(true);
    expect(await durable.get("00000001")).toBeUndefined();
    expect(await composite.delete("missing")).toBe(false);
  });

  it("reports duplicate IDs as corruption for list, get, and delete", async () => {
    const memory = repository();
    const durable = repository();
    await memory.create(job("00000001"));
    await durable.create(job("00000001"));
    const composite = new CompositeTaskRepository(memory, durable);

    await expect(composite.list()).rejects.toBeInstanceOf(RepositoryCorruptionError);
    await expect(composite.get("00000001")).rejects.toBeInstanceOf(RepositoryCorruptionError);
    await expect(composite.delete("00000001")).rejects.toBeInstanceOf(RepositoryCorruptionError);
    expect(await memory.get("00000001")).toBeDefined();
    expect(await durable.get("00000001")).toBeDefined();
  });
});
