import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/domain/ids.js";
import {
  BarrierConflictError,
  BarrierProofError,
  BarrierTokenError,
  classifyBarrier,
  getProcessInstanceId,
  matchesBarrierEnvelope,
  SessionStateStore,
  type ProcessIdentity,
} from "../../src/coordination/state-store.js";
import { OnDemandLeader } from "../../src/coordination/leader.js";
import {
  type FileSystem,
  FileSafetyError,
  nodeFileSystem,
} from "../../src/repositories/file-lock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const ownerOne: ProcessIdentity = {
  processInstanceId: "11111111-1111-4111-8111-111111111111",
  pid: 111_111,
};
const ownerTwo: ProcessIdentity = {
  processInstanceId: "22222222-2222-4222-8222-222222222222",
  pid: 222_222,
};
const prompt = "private scheduled prompt\n[pi-loop occurrence: aaaaaaaaaaaaaaaa]";

async function temporaryAgent() {
  const canonicalTmp = await realpath(tmpdir());
  const path = await mkdtemp(join(canonicalTmp, "pi-loop-coordination-"));
  const cleanup = () => rm(path, { recursive: true, force: true });
  cleanups.push(cleanup);
  return { path, cleanup };
}

async function persistedFixture(
  changes: Partial<ConstructorParameters<typeof SessionStateStore>[0]> = {},
) {
  const agent = await temporaryAgent();
  const sessionFile = join(agent.path, "sessions", "session.jsonl");
  const store = new SessionStateStore({
    agentDir: agent.path,
    sessionId: "session-1",
    sessionFile,
    pid: ownerOne.pid,
    processStartedAt: 1,
    sleep: async () => undefined,
    ...changes,
  });
  return { ...agent, sessionFile, store };
}

async function leaseAndBarrier(
  store: SessionStateStore,
  owner: ProcessIdentity = ownerOne,
  now = 1_000,
) {
  const lease = await store.acquireOrRenewLease(owner, now);
  if (lease === undefined) throw new Error("expected a lease");
  const barrier = await store.createBarrier({
    leaseToken: lease.token,
    owner,
    taskId: "1234abcd",
    occurrenceToken: "a".repeat(16),
    envelopedPrompt: prompt,
    createdAt: now,
  });
  return { lease, barrier };
}

function esrch(): NodeJS.ErrnoException {
  return Object.assign(new Error("missing"), { code: "ESRCH" });
}

function eperm(): NodeJS.ErrnoException {
  return Object.assign(new Error("denied"), { code: "EPERM" });
}

describe("SessionStateStore identity and filesystem safety", () => {
  it("uses full SHA-256 file and ephemeral session keys in agent-dir state", async () => {
    const fixture = await persistedFixture();
    const expectedKey = `file:${fixture.sessionFile}`;
    const expectedHash = sha256Hex(expectedKey);
    expect(fixture.store.sessionKey).toBe(expectedKey);
    expect(fixture.store.sessionHash).toBe(expectedHash);
    expect(fixture.store.leasePath).toBe(
      join(fixture.path, "state", "pi-loop", "leases", `${expectedHash}.json`),
    );
    expect(fixture.store.barrierPath).toBe(
      join(fixture.path, "state", "pi-loop", "barriers", `${expectedHash}.json`),
    );
    expect(fixture.store.lockPath).toBe(
      join(fixture.path, "state", "pi-loop", "locks", `${expectedHash}.lock`),
    );
    expect(expectedHash).toHaveLength(64);

    const ephemeral = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "ephemeral-session",
      sessionFile: null,
    });
    expect(ephemeral.sessionKey).toBe("ephemeral:ephemeral-session");
    expect(ephemeral.sessionHash).toBe(sha256Hex("ephemeral:ephemeral-session"));
    expect(ephemeral.leasePath).toBeUndefined();
    expect(ephemeral.barrierPath.endsWith(`${ephemeral.sessionHash}.json`)).toBe(true);
  });

  it("keeps one valid process UUID on globalThis across runtime recreation", () => {
    const symbol = Symbol.for("pi-loop.process-instance");
    const globals = globalThis as typeof globalThis & Record<symbol, unknown>;
    const previous = globals[symbol];
    try {
      delete globals[symbol];
      const create = vi.fn(() => "33333333-3333-4333-8333-333333333333");
      expect(getProcessInstanceId(create)).toBe("33333333-3333-4333-8333-333333333333");
      expect(getProcessInstanceId(create)).toBe("33333333-3333-4333-8333-333333333333");
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete globals[symbol];
      else globals[symbol] = previous;
    }
  });

  it("creates user-only state directories and records", async () => {
    const fixture = await persistedFixture();
    await leaseAndBarrier(fixture.store);
    if (process.platform === "win32") return;

    expect((await lstat(join(fixture.path, "state"))).mode & 0o777).toBe(0o700);
    expect((await lstat(join(fixture.path, "state", "pi-loop"))).mode & 0o777).toBe(0o700);
    if (fixture.store.leasePath === undefined) throw new Error("missing lease path");
    expect((await lstat(fixture.store.leasePath)).mode & 0o777).toBe(0o600);
    expect((await lstat(fixture.store.barrierPath)).mode & 0o777).toBe(0o600);
  });

  it("rejects symlinked descendants and state records", async () => {
    const fixture = await persistedFixture();
    const outside = await temporaryAgent();
    await symlink(outside.path, join(fixture.path, "state"));
    await expect(fixture.store.readBarrier()).rejects.toBeInstanceOf(FileSafetyError);

    await rm(join(fixture.path, "state"), { force: true });
    await fixture.store.readBarrier();
    await writeFile(join(outside.path, "lease.json"), "{}\n", { mode: 0o600 });
    if (fixture.store.leasePath === undefined) throw new Error("missing lease path");
    await symlink(join(outside.path, "lease.json"), fixture.store.leasePath);
    await expect(fixture.store.readLease()).rejects.toBeInstanceOf(FileSafetyError);
  });

  it("fails closed on oversized and unknown-field records", async () => {
    const fixture = await persistedFixture();
    const lease = await fixture.store.acquireOrRenewLease(ownerOne, 1_000);
    if (lease === undefined || fixture.store.leasePath === undefined) throw new Error("no lease");
    await writeFile(fixture.store.leasePath, `${JSON.stringify({ ...lease, extra: true })}\n`);
    await expect(fixture.store.readLease()).rejects.toThrow(/invalid lease schema/);
    await writeFile(fixture.store.leasePath, "x".repeat(8 * 1024 + 1));
    await expect(fixture.store.readLease()).rejects.toThrow(/exceeds 8 KiB/);
  });
});

describe("persisted lease lifecycle", () => {
  it("binds recorded ownership to the state store process PID", async () => {
    const fixture = await persistedFixture();
    await expect(fixture.store.acquireOrRenewLease(ownerTwo, 1_000)).rejects.toThrow(
      "owner PID does not match this state store",
    );
    expect(await fixture.store.readLease()).toBeUndefined();
  });

  it("acquires for 15 seconds, adopts on same-process reload, and fences release tokens", async () => {
    const fixture = await persistedFixture();
    const lease = await fixture.store.acquireOrRenewLease(ownerOne, 1_000);
    expect(lease).toMatchObject({
      processInstanceId: ownerOne.processInstanceId,
      pid: ownerOne.pid,
      acquiredAt: 1_000,
      expiresAt: 16_000,
    });

    const reloaded = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerOne.pid,
      processStartedAt: 1,
      sleep: async () => undefined,
    });
    const adopted = await reloaded.acquireOrRenewLease(ownerOne, 2_000);
    expect(adopted?.token).toBe(lease?.token);
    expect(adopted).toMatchObject({ acquiredAt: 1_000, expiresAt: 17_000 });

    await reloaded.releaseLease("f".repeat(32));
    expect((await reloaded.readLease())?.token).toBe(lease?.token);
    if (lease === undefined) throw new Error("no lease");
    await reloaded.releaseLease(lease.token);
    expect(await reloaded.readLease()).toBeUndefined();
  });

  it("takes over only after expiry and an ESRCH proof", async () => {
    const fixture = await persistedFixture();
    await fixture.store.acquireOrRenewLease(ownerOne, 1_000);
    const probe = vi.fn(async () => {
      throw esrch();
    });
    const contender = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerTwo.pid,
      processStartedAt: 2,
      pidProbe: probe,
      sleep: async () => undefined,
    });

    expect(await contender.acquireOrRenewLease(ownerTwo, 15_999)).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    const takeover = await contender.acquireOrRenewLease(ownerTwo, 16_000);
    expect(takeover).toMatchObject({ pid: ownerTwo.pid, acquiredAt: 16_000, expiresAt: 31_000 });
    expect(probe).toHaveBeenCalledWith(ownerOne.pid);
  });

  it.each([
    ["live", async () => undefined],
    ["EPERM", async () => Promise.reject(eperm())],
    ["ambiguous", async () => Promise.reject(new Error("probe failed"))],
  ])("keeps an expired %s owner fenced", async (_name, pidProbe) => {
    const fixture = await persistedFixture();
    await fixture.store.acquireOrRenewLease(ownerOne, 1_000);
    const contender = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerTwo.pid,
      processStartedAt: 2,
      pidProbe,
      sleep: async () => undefined,
    });
    expect(await contender.acquireOrRenewLease(ownerTwo, 16_000)).toBeUndefined();
    expect((await contender.readLease())?.pid).toBe(ownerOne.pid);
  });

  it("acquires on demand, renews at five seconds, holds for activity, and releases when idle", async () => {
    const fixture = await persistedFixture();
    let now = 1_000;
    const leader = new OnDemandLeader({ store: fixture.store, owner: ownerOne, now: () => now });
    const idle = { dueWork: false, queuedWork: false, running: false, barrierActive: false };

    expect(await leader.update(idle)).toBe(false);
    expect(await fixture.store.readLease()).toBeUndefined();
    expect(await leader.update({ ...idle, dueWork: true })).toBe(true);
    const original = await fixture.store.readLease();
    expect(original?.expiresAt).toBe(16_000);

    now = 5_999;
    expect(await leader.update({ ...idle, queuedWork: true })).toBe(true);
    expect((await fixture.store.readLease())?.expiresAt).toBe(16_000);
    now = 6_000;
    expect(await leader.update({ ...idle, running: true })).toBe(true);
    expect((await fixture.store.readLease())?.expiresAt).toBe(21_000);

    expect(await leader.update(idle)).toBe(false);
    expect(await fixture.store.readLease()).toBeUndefined();
  });

  it("retains its token after a release storage error so idle release can retry", async () => {
    const agent = await temporaryAgent();
    const sessionFile = join(agent.path, "session.jsonl");
    const hash = sha256Hex(`file:${sessionFile}`);
    const leasePath = join(agent.path, "state", "pi-loop", "leases", `${hash}.json`);
    let rejectRelease = true;
    const fileSystem: FileSystem = {
      ...nodeFileSystem,
      async rename(from, to) {
        if (rejectRelease && from === leasePath && to.includes(".release-")) {
          throw Object.assign(new Error("release storage failed"), { code: "EIO" });
        }
        await nodeFileSystem.rename(from, to);
      },
    };
    const store = new SessionStateStore({
      agentDir: agent.path,
      sessionId: "session-1",
      sessionFile,
      pid: ownerOne.pid,
      processStartedAt: 1,
      fileSystem,
      sleep: async () => undefined,
    });
    const leader = new OnDemandLeader({ store, owner: ownerOne, now: () => 1_000 });
    const idle = { dueWork: false, queuedWork: false, running: false, barrierActive: false };
    await leader.update({ ...idle, dueWork: true });

    await expect(leader.update(idle)).rejects.toThrow("release storage failed");
    expect(leader.isLeader).toBe(true);
    expect(leader.leaseToken).toBeDefined();
    rejectRelease = false;
    expect(await leader.update(idle)).toBe(false);
    expect(await store.readLease()).toBeUndefined();
  });

  it("uses runtime-only on-demand leadership for ephemeral sessions", async () => {
    const fixture = await persistedFixture();
    const ephemeral = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "ephemeral",
      sessionFile: null,
      pid: ownerOne.pid,
    });
    const leader = new OnDemandLeader({ store: ephemeral, owner: ownerOne, now: () => 1_000 });
    const idle = { dueWork: false, queuedWork: false, running: false, barrierActive: false };
    expect(await leader.update({ ...idle, dueWork: true })).toBe(true);
    expect(await ephemeral.readLease()).toBeUndefined();
    expect(await leader.update(idle)).toBe(false);
  });
});

describe("persisted dispatch barrier and proof rules", () => {
  it("persists before the claim callback and never writes prompt text", async () => {
    const fixture = await persistedFixture();
    const leader = new OnDemandLeader({
      store: fixture.store,
      owner: ownerOne,
      now: () => 1_000,
    });
    await leader.update({ dueWork: true, queuedWork: false, running: false, barrierActive: false });

    let observedBeforeClaim = false;
    const prepared = await leader.createBarrierBeforeClaim(
      {
        taskId: "1234abcd",
        occurrenceToken: "a".repeat(16),
        envelopedPrompt: prompt,
        createdAt: 1_000,
      },
      async () => {
        observedBeforeClaim = (await fixture.store.readBarrier())?.state === "pending";
        return { claimed: true };
      },
    );
    expect(prepared?.result).toEqual({ claimed: true });
    expect(observedBeforeClaim).toBe(true);
    const bytes = await readFile(fixture.store.barrierPath, "utf8");
    expect(bytes).not.toContain(prompt);
    expect(bytes).not.toContain("private scheduled prompt");
    expect(JSON.parse(bytes).envelopedPromptSha256).toBe(sha256Hex(prompt));
  });

  it("clears only its pending barrier when a claim fails before dispatch", async () => {
    const fixture = await persistedFixture();
    const leader = new OnDemandLeader({
      store: fixture.store,
      owner: ownerOne,
      now: () => 1_000,
    });
    await leader.update({ dueWork: true, queuedWork: false, running: false, barrierActive: false });
    const input = {
      taskId: "1234abcd",
      occurrenceToken: "a".repeat(16),
      envelopedPrompt: prompt,
      createdAt: 1_000,
    };

    expect(await leader.createBarrierBeforeClaim(input, async () => undefined)).toBeUndefined();
    expect(await fixture.store.readBarrier()).toBeUndefined();
    await expect(
      leader.createBarrierBeforeClaim(input, async () => {
        throw new Error("claim storage failed");
      }),
    ).rejects.toThrow("claim storage failed");
    expect(await fixture.store.readBarrier()).toBeUndefined();
  });

  it("clears an owned never-sent pending barrier but never a running barrier", async () => {
    const fixture = await persistedFixture();
    const leader = new OnDemandLeader({
      store: fixture.store,
      owner: ownerOne,
      now: () => 1_000,
    });
    await leader.update({ dueWork: true, queuedWork: false, running: false, barrierActive: false });
    const input = {
      taskId: "1234abcd",
      occurrenceToken: "a".repeat(16),
      envelopedPrompt: prompt,
      createdAt: 1_000,
    };
    await leader.createBarrierBeforeClaim(input, async () => ({ claimed: true }));
    await leader.clearUndispatchedBarrier(input.occurrenceToken);
    expect(await fixture.store.readBarrier()).toBeUndefined();

    await leader.createBarrierBeforeClaim(input, async () => ({ claimed: true }));
    await leader.markBarrierRunning(input.occurrenceToken, input.envelopedPrompt, 1_000);
    await expect(leader.clearUndispatchedBarrier(input.occurrenceToken)).rejects.toBeInstanceOf(
      BarrierProofError,
    );
    expect(await fixture.store.readBarrier()).toMatchObject({ state: "running" });
    await leader.clearSettledBarrier(input.occurrenceToken, input.envelopedPrompt);
  });

  it("requires the current lease and rejects a second active barrier", async () => {
    const fixture = await persistedFixture();
    const { lease } = await leaseAndBarrier(fixture.store);
    await expect(
      fixture.store.createBarrier({
        leaseToken: lease.token,
        owner: ownerOne,
        taskId: "deadbeef",
        occurrenceToken: "b".repeat(16),
        envelopedPrompt: "another",
        createdAt: 1_001,
      }),
    ).rejects.toBeInstanceOf(BarrierConflictError);

    await fixture.store.clearBarrier("a".repeat(16), {
      kind: "claim-failed",
      owner: ownerOne,
    });
    await fixture.store.releaseLease(lease.token);
    await expect(
      fixture.store.createBarrier({
        leaseToken: lease.token,
        owner: ownerOne,
        taskId: "deadbeef",
        occurrenceToken: "b".repeat(16),
        envelopedPrompt: "another",
        createdAt: 1_001,
      }),
    ).rejects.toThrow(/current session lease/);
  });

  it("matches the exact occurrence token and prompt hash", async () => {
    const fixture = await persistedFixture();
    const { barrier } = await leaseAndBarrier(fixture.store);
    expect(matchesBarrierEnvelope(barrier, "a".repeat(16), prompt)).toBe(true);
    expect(matchesBarrierEnvelope(barrier, "b".repeat(16), prompt)).toBe(false);
    expect(matchesBarrierEnvelope(barrier, "a".repeat(16), `${prompt}!`)).toBe(false);
  });

  it("transitions pending to running and clears only an exact settled event", async () => {
    const fixture = await persistedFixture();
    const { lease } = await leaseAndBarrier(fixture.store);
    const start = {
      occurrenceToken: "a".repeat(16),
      envelopedPrompt: prompt,
      owner: ownerOne,
      leaseToken: lease.token,
      startedAt: 2_000,
    };
    await expect(
      fixture.store.markRunning({ ...start, occurrenceToken: "b".repeat(16) }),
    ).rejects.toBeInstanceOf(BarrierTokenError);
    await fixture.store.markRunning(start);
    expect(await fixture.store.readBarrier()).toMatchObject({ state: "running", startedAt: 2_000 });

    await expect(
      fixture.store.clearBarrier("a".repeat(16), {
        kind: "settled-event",
        owner: ownerOne,
        envelopedPrompt: `${prompt}!`,
      }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    expect(await fixture.store.readBarrier()).toBeDefined();
    await fixture.store.clearBarrier("a".repeat(16), {
      kind: "settled-event",
      owner: ownerOne,
      envelopedPrompt: prompt,
    });
    expect(await fixture.store.readBarrier()).toBeUndefined();
  });

  it("keeps the barrier pending when running correlation or ownership is wrong", async () => {
    const fixture = await persistedFixture();
    const { lease, barrier } = await leaseAndBarrier(fixture.store);
    const start = {
      occurrenceToken: barrier.occurrenceToken,
      envelopedPrompt: prompt,
      owner: ownerOne,
      leaseToken: lease.token,
      startedAt: 2_000,
    };

    await expect(
      fixture.store.markRunning({ ...start, envelopedPrompt: `${prompt}!` }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    expect(await fixture.store.readBarrier()).toEqual(barrier);

    const foreignStore = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerTwo.pid,
      processStartedAt: 2,
      sleep: async () => undefined,
    });
    await expect(foreignStore.markRunning({ ...start, owner: ownerTwo })).rejects.toThrow();
    expect(await fixture.store.readBarrier()).toEqual(barrier);

    await expect(
      fixture.store.markRunning({ ...start, leaseToken: "f".repeat(32) }),
    ).rejects.toThrow(/current session lease/);
    expect(await fixture.store.readBarrier()).toEqual(barrier);

    await fixture.store.releaseLease(lease.token);
    const replacement = await fixture.store.acquireOrRenewLease(ownerOne, 1_500);
    if (replacement === undefined) throw new Error("expected replacement lease");
    expect(replacement.token).not.toBe(lease.token);
    await expect(fixture.store.markRunning(start)).rejects.toThrow(/current session lease/);
    expect(await fixture.store.readBarrier()).toEqual(barrier);
  });

  it("rejects a current lease owner that does not own the pending barrier", async () => {
    const fixture = await persistedFixture();
    const { lease, barrier } = await leaseAndBarrier(fixture.store);
    await fixture.store.releaseLease(lease.token);
    const foreignStore = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerTwo.pid,
      processStartedAt: 2,
      sleep: async () => undefined,
    });
    const foreignLease = await foreignStore.acquireOrRenewLease(ownerTwo, 1_500);
    if (foreignLease === undefined) throw new Error("expected foreign lease");

    await expect(
      foreignStore.markRunning({
        occurrenceToken: barrier.occurrenceToken,
        envelopedPrompt: prompt,
        owner: ownerTwo,
        leaseToken: foreignLease.token,
        startedAt: 2_000,
      }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    expect(await fixture.store.readBarrier()).toEqual(barrier);
  });

  it("classifies pending uncertainty at five seconds without age-clearing it", async () => {
    const fixture = await persistedFixture();
    const { barrier } = await leaseAndBarrier(fixture.store, ownerOne, 1_000);
    expect(classifyBarrier(barrier, 5_999)).toBe("pending");
    expect(classifyBarrier(barrier, 6_000)).toBe("quarantined");
    expect(await fixture.store.readBarrier()).toEqual(barrier);
  });

  it("survives reload and clears a verified terminal transcript only while Pi is idle", async () => {
    const fixture = await persistedFixture();
    await leaseAndBarrier(fixture.store);
    const reloaded = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerOne.pid,
      processStartedAt: 1,
      sleep: async () => undefined,
    });
    expect(await reloaded.readBarrier()).toBeDefined();
    const messages = [
      { role: "user" as const, content: prompt },
      { role: "assistant" as const, content: "done", terminal: true },
    ];
    await expect(
      reloaded.clearBarrier("a".repeat(16), {
        kind: "terminal-transcript",
        piIdle: false,
        messages,
      }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    await reloaded.clearBarrier("a".repeat(16), {
      kind: "terminal-transcript",
      piIdle: true,
      messages,
    });
    expect(await reloaded.readBarrier()).toBeUndefined();
  });

  it("rejects incomplete or mismatched transcript evidence", async () => {
    const fixture = await persistedFixture();
    await leaseAndBarrier(fixture.store);
    await expect(
      fixture.store.clearBarrier("a".repeat(16), {
        kind: "terminal-transcript",
        piIdle: true,
        messages: [
          { role: "user", content: `${prompt}!` },
          { role: "assistant", content: "done", terminal: true },
        ],
      }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    await expect(
      fixture.store.clearBarrier("a".repeat(16), {
        kind: "terminal-transcript",
        piIdle: true,
        messages: [
          { role: "user", content: prompt },
          { role: "assistant", content: "partial", terminal: false },
        ],
      }),
    ).rejects.toBeInstanceOf(BarrierProofError);
    expect(await fixture.store.readBarrier()).toBeDefined();
  });

  it("allows a different process to clear only with dead-owner proof", async () => {
    const fixture = await persistedFixture();
    await leaseAndBarrier(fixture.store);
    const deadProbe = vi.fn(async () => {
      throw esrch();
    });
    const later = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "session-1",
      sessionFile: fixture.sessionFile,
      pid: ownerTwo.pid,
      processStartedAt: 2,
      pidProbe: deadProbe,
      sleep: async () => undefined,
    });
    await later.clearBarrier("a".repeat(16), {
      kind: "dead-owner",
      requester: ownerTwo,
    });
    expect(deadProbe).toHaveBeenCalledWith(ownerOne.pid);
    expect(await later.readBarrier()).toBeUndefined();
  });

  it("pauses on live, EPERM, or ambiguous dead-owner evidence", async () => {
    for (const pidProbe of [
      async () => undefined,
      async () => Promise.reject(eperm()),
      async () => Promise.reject(new Error("unknown")),
    ]) {
      const fixture = await persistedFixture();
      await leaseAndBarrier(fixture.store);
      const later = new SessionStateStore({
        agentDir: fixture.path,
        sessionId: "session-1",
        sessionFile: fixture.sessionFile,
        pid: ownerTwo.pid,
        processStartedAt: 2,
        pidProbe,
        sleep: async () => undefined,
      });
      await expect(
        later.clearBarrier("a".repeat(16), {
          kind: "dead-owner",
          requester: ownerTwo,
        }),
      ).rejects.toBeInstanceOf(BarrierProofError);
      expect(await later.readBarrier()).toBeDefined();
    }
  });

  it("persists ephemeral barriers across runtime recreation without a lease", async () => {
    const fixture = await persistedFixture();
    const first = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "ephemeral",
      sessionFile: null,
      pid: ownerOne.pid,
    });
    await first.createBarrier({
      owner: ownerOne,
      taskId: "1234abcd",
      occurrenceToken: "a".repeat(16),
      envelopedPrompt: prompt,
      createdAt: 1_000,
    });
    const reloaded = new SessionStateStore({
      agentDir: fixture.path,
      sessionId: "ephemeral",
      sessionFile: null,
    });
    expect(await reloaded.readBarrier()).toMatchObject({
      sessionKey: "ephemeral:ephemeral",
      sessionFile: null,
      state: "pending",
    });
  });
});
