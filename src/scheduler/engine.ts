import type { LeaderActivity, OnDemandLeader } from "../coordination/leader.js";
import {
  BARRIER_QUARANTINE_MS,
  classifyBarrier,
  matchesBarrierEnvelope,
  type SessionStateStore,
} from "../coordination/state-store.js";
import { newToken } from "../domain/ids.js";
import type { DispatchBarrierV1, SchedulerJob } from "../domain/types.js";
import { RepositoryCorruptionError, type TaskRepository } from "../repositories/contracts.js";
import { resumeJob } from "./advance.js";
import {
  type CancelableSchedulerTimer,
  type SchedulerClock,
  systemSchedulerClock,
} from "./clock.js";

const MAX_SCAN_DELAY_MS = 1_000;
const ENVELOPE = /^\[pi-loop task ([0-9a-f]{8}) occurrence ([0-9a-f]{16})\]\n/;
const OCCURRENCE_TOKEN = /^[0-9a-f]{16}$/;

export interface DispatchPort {
  /** Resolve dispatch-only prompt content without mutating the stored job. */
  prepare?(job: SchedulerJob): Promise<SchedulerJob>;
  send(envelopedPrompt: string): void;
}

export type SchedulerStateName = "stopped" | "idle" | "waiting" | "pending" | "running" | "paused";

export interface SchedulerState {
  readonly state: SchedulerStateName;
  readonly started: boolean;
  readonly queuedJobs: number;
  readonly activeTaskId: string | null;
  readonly nextWakeAt: number | null;
  readonly unconfirmedDispatch: boolean;
  readonly lastError: string | null;
}

export type SchedulerStatus = SchedulerState;

export interface SchedulerEvents {
  onState(change: SchedulerState): void;
}

export interface CorrelationInput {
  readonly source: string;
  readonly text: string;
}

export interface SchedulerEngineOptions {
  readonly repositories: readonly TaskRepository[];
  readonly store: SessionStateStore;
  readonly leader: OnDemandLeader;
  readonly dispatch: DispatchPort;
  readonly isIdle: () => boolean;
  readonly clock?: SchedulerClock;
  readonly events?: SchedulerEvents;
  readonly occurrenceToken?: () => string;
}

interface RepositoryJob {
  readonly repository: TaskRepository;
  readonly job: SchedulerJob;
}

interface ActiveDispatch {
  barrier: DispatchBarrierV1;
  envelope: string | undefined;
  observedInput: string | undefined;
  restored: boolean;
}

function compareJobs(left: RepositoryJob, right: RepositoryJob): number {
  return (
    left.job.nextRunAt - right.job.nextRunAt ||
    left.job.createdAt - right.job.createdAt ||
    (left.job.id < right.job.id ? -1 : left.job.id > right.job.id ? 1 : 0)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function assertNow(now: number): void {
  if (!validTimestamp(now)) throw new RangeError("scheduler clock must return a safe timestamp");
}

function activity(changes: Partial<LeaderActivity> = {}): LeaderActivity {
  return {
    dueWork: false,
    queuedWork: false,
    running: false,
    barrierActive: false,
    ...changes,
  };
}

function envelopeFor(job: SchedulerJob, occurrenceToken: string): string {
  return `[pi-loop task ${job.id} occurrence ${occurrenceToken}]\n${job.prompt}`;
}

function envelopeMatches(barrier: DispatchBarrierV1, prompt: string): boolean {
  const parsed = ENVELOPE.exec(prompt);
  return (
    parsed?.[1] === barrier.taskId &&
    parsed[2] === barrier.occurrenceToken &&
    matchesBarrierEnvelope(barrier, parsed[2], prompt)
  );
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const text: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const candidate = part as Record<string, unknown>;
    if (candidate.type === "text" && typeof candidate.text === "string") {
      text.push(candidate.text);
    }
  }
  return text.length === 0 ? undefined : text.join("");
}

function directMessage(value: unknown): { role: string; content: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const directContent = contentText(record.content);
  if (typeof record.role === "string" && directContent !== undefined) {
    return { role: record.role, content: directContent };
  }
  const message = record.message;
  if (typeof message !== "object" || message === null) return undefined;
  const nested = message as Record<string, unknown>;
  const nestedContent = contentText(nested.content);
  return typeof nested.role === "string" && nestedContent !== undefined
    ? { role: nested.role, content: nestedContent }
    : undefined;
}

function matchingBranchEnvelope(
  barrier: DispatchBarrierV1,
  branch: readonly unknown[],
): string | undefined {
  for (const entry of branch) {
    const message = directMessage(entry);
    if (message?.role === "user" && envelopeMatches(barrier, message.content)) {
      return message.content;
    }
  }
  return undefined;
}

function effectiveDeadline(job: SchedulerJob): number {
  if (job.state === "paused_error") return Number.POSITIVE_INFINITY;
  if (job.kind === "wakeup") return Math.min(job.nextRunAt, job.expiresAt);
  if (job.recurring) return Math.min(job.nextRunAt, job.expiresAt);
  if (job.expiresAt === Number.MAX_SAFE_INTEGER) return job.nextRunAt;
  return Math.min(job.nextRunAt, job.expiresAt + 1);
}

function isDue(job: SchedulerJob, now: number): boolean {
  if (job.state !== "scheduled") return false;
  return job.nextRunAt <= now || (job.kind === "cron" && job.recurring && job.expiresAt <= now);
}

export class SchedulerEngine {
  readonly #repositories: readonly TaskRepository[];
  readonly #store: SessionStateStore;
  readonly #leader: OnDemandLeader;
  readonly #dispatch: DispatchPort;
  readonly #isIdle: () => boolean;
  readonly #clock: SchedulerClock;
  readonly #events: SchedulerEvents | undefined;
  readonly #occurrenceToken: () => string;
  #operations: Promise<void> = Promise.resolve();
  #requestedGeneration = 0;
  #activeGeneration = 0;
  #timerSequence = 0;
  #timer: CancelableSchedulerTimer | undefined;
  #started = false;
  #needsResume = false;
  #active: ActiveDispatch | undefined;
  #fatalError: string | undefined;
  #lastError: string | undefined;
  #status: SchedulerStatus = {
    state: "stopped",
    started: false,
    queuedJobs: 0,
    activeTaskId: null,
    nextWakeAt: null,
    unconfirmedDispatch: false,
    lastError: null,
  };
  #lastPublished = JSON.stringify(this.#status);

  constructor(options: SchedulerEngineOptions) {
    if (options.repositories.length === 0) {
      throw new RangeError("scheduler requires at least one task repository");
    }
    this.#repositories = [...options.repositories];
    this.#store = options.store;
    this.#leader = options.leader;
    this.#dispatch = options.dispatch;
    this.#isIdle = options.isIdle;
    this.#clock = options.clock ?? systemSchedulerClock;
    this.#events = options.events;
    this.#occurrenceToken = options.occurrenceToken ?? (() => newToken(8));
  }

  start(): Promise<void> {
    const generation = ++this.#requestedGeneration;
    return this.#enqueue(async () => {
      if (generation !== this.#requestedGeneration) return;
      this.#activeGeneration = generation;
      this.#started = true;
      this.#needsResume = true;
      this.#fatalError = undefined;
      this.#lastError = undefined;
      this.#publish({
        state: "idle",
        started: true,
        queuedJobs: 0,
        activeTaskId: null,
        nextWakeAt: null,
        unconfirmedDispatch: false,
        lastError: null,
      });
      await this.#runScan(generation);
    });
  }

  stop(): Promise<void> {
    const generation = ++this.#requestedGeneration;
    return this.#enqueue(async () => {
      this.#activeGeneration = generation;
      this.#started = false;
      this.#needsResume = false;
      this.#cancelTimer();
      this.#active = undefined;
      await this.#leader.release().catch((error: unknown) => {
        this.#lastError = errorMessage(error);
      });
      this.#publish({
        state: "stopped",
        started: false,
        queuedJobs: 0,
        activeTaskId: null,
        nextWakeAt: null,
        unconfirmedDispatch: false,
        lastError: this.#lastError ?? null,
      });
    });
  }

  rescan(): Promise<void> {
    const generation = this.#requestedGeneration;
    return this.#enqueue(async () => {
      if (!this.#started || generation !== this.#activeGeneration) return;
      if (this.#fatalError !== undefined) {
        this.#fatalError = undefined;
        this.#lastError = undefined;
      }
      await this.#runScan(generation);
    });
  }

  onInput(event: CorrelationInput): Promise<void> {
    const generation = this.#requestedGeneration;
    return this.#enqueueEvent(generation, async () => {
      if (event.source !== "extension") return;
      const barrier = await this.#store.readBarrier();
      this.#synchronizeBarrier(barrier);
      if (barrier === undefined || !envelopeMatches(barrier, event.text)) return;
      if (this.#active !== undefined) this.#active.observedInput = event.text;
    });
  }

  onBeforeAgentStart(prompt: string): Promise<void> {
    const generation = this.#requestedGeneration;
    return this.#enqueueEvent(generation, async () => {
      const barrier = await this.#store.readBarrier();
      this.#synchronizeBarrier(barrier);
      const active = this.#active;
      if (
        barrier === undefined ||
        active === undefined ||
        (active.observedInput !== prompt && !(active.restored && barrier.state === "pending")) ||
        !envelopeMatches(barrier, prompt)
      ) {
        return;
      }

      const now = this.#now();
      const leading = await this.#leader.update(activity({ barrierActive: true }), now);
      if (!leading || !this.#isCurrent(generation)) return;
      if (!(await this.#leader.markBarrierRunning(barrier.occurrenceToken, prompt, now))) return;
      const running = await this.#store.readBarrier();
      this.#synchronizeBarrier(running);
      if (this.#active !== undefined) {
        this.#active.envelope = prompt;
        this.#active.restored = false;
      }
      this.#publishActive(running, 0);
      this.#schedule(generation, MAX_SCAN_DELAY_MS);
    });
  }

  onAgentSettled(branch: readonly unknown[]): Promise<void> {
    const generation = this.#requestedGeneration;
    return this.#enqueueEvent(generation, async () => {
      const barrier = await this.#store.readBarrier();
      this.#synchronizeBarrier(barrier);
      const active = this.#active;
      if (barrier?.state !== "running" || active === undefined) return;

      const envelope = matchingBranchEnvelope(barrier, branch);
      if (envelope === undefined || !envelopeMatches(barrier, envelope)) return;
      const leading = await this.#leader.update(
        activity({ running: true, barrierActive: true }),
        this.#now(),
      );
      if (!leading || !this.#isCurrent(generation)) return;
      await this.#leader.clearSettledBarrier(barrier.occurrenceToken, envelope);
      this.#active = undefined;
      await this.#runScan(generation);
    });
  }

  status(): SchedulerStatus {
    return structuredClone(this.#status);
  }

  #enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.#operations.then(operation);
    this.#operations = result.catch(() => undefined);
    return result;
  }

  #enqueueEvent(generation: number, operation: () => Promise<void>): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#isCurrent(generation)) return;
      try {
        await operation();
      } catch (error) {
        await this.#pause(error);
      }
    });
  }

  #isCurrent(generation: number): boolean {
    return (
      this.#started &&
      generation === this.#requestedGeneration &&
      generation === this.#activeGeneration
    );
  }

  #now(): number {
    const now = this.#clock.now();
    assertNow(now);
    return now;
  }

  async #runScan(generation: number): Promise<void> {
    if (!this.#isCurrent(generation)) return;
    this.#cancelTimer();
    try {
      await this.#scan(generation);
    } catch (error) {
      await this.#pause(error);
    }
  }

  async #scan(generation: number): Promise<void> {
    const now = this.#now();
    const barrier = await this.#store.readBarrier();
    if (!this.#isCurrent(generation)) return;
    this.#synchronizeBarrier(barrier);

    let jobs = await this.#listJobs();
    if (!this.#isCurrent(generation)) return;
    if (this.#needsResume) {
      const resume = await this.#resumeDurableJobs(jobs, now, barrier?.taskId);
      if (!this.#isCurrent(generation)) return;
      this.#needsResume = resume.deferred;
      if (resume.changed) jobs = await this.#listJobs();
    }

    if (barrier !== undefined) {
      const queuedJobs = jobs.filter(({ job }) => isDue(job, now)).length;
      await this.#leader.update(
        activity({
          queuedWork: queuedJobs > 0,
          running: barrier.state === "running",
          barrierActive: true,
        }),
        now,
      );
      if (!this.#isCurrent(generation)) return;
      this.#publishActive(barrier, queuedJobs);
      const quarantineAt = barrier.createdAt + BARRIER_QUARANTINE_MS;
      const delay =
        barrier.state === "pending" && now < quarantineAt
          ? Math.min(MAX_SCAN_DELAY_MS, quarantineAt - now)
          : MAX_SCAN_DELAY_MS;
      this.#schedule(generation, delay);
      return;
    }

    const removed = await this.#removeExpiredWithoutDispatch(jobs, now);
    if (!this.#isCurrent(generation)) return;
    if (removed) jobs = await this.#listJobs();

    const due = jobs.filter(({ job }) => isDue(job, now)).sort(compareJobs);
    if (due.length > 0) {
      const leading = await this.#leader.update(activity({ dueWork: true }), now);
      if (!this.#isCurrent(generation)) return;
      if (!leading || !this.#isIdle()) {
        this.#publish({
          state: "waiting",
          started: true,
          queuedJobs: due.length,
          activeTaskId: null,
          nextWakeAt: null,
          unconfirmedDispatch: false,
          lastError: this.#lastError ?? null,
        });
        this.#schedule(generation, MAX_SCAN_DELAY_MS);
        return;
      }
      const candidate = due[0];
      if (candidate !== undefined) {
        const dispatched = await this.#claimAndDispatch(candidate, now, generation, due.length);
        if (dispatched || !this.#isCurrent(generation)) return;
      }
      this.#schedule(generation, MAX_SCAN_DELAY_MS);
      return;
    }

    await this.#leader.update(activity(), now);
    if (!this.#isCurrent(generation)) return;
    const nearest = jobs.reduce(
      (result, { job }) => Math.min(result, effectiveDeadline(job)),
      Number.POSITIVE_INFINITY,
    );
    this.#publish({
      state: jobs.length === 0 ? "idle" : "waiting",
      started: true,
      queuedJobs: 0,
      activeTaskId: null,
      nextWakeAt: null,
      unconfirmedDispatch: false,
      lastError: this.#lastError ?? null,
    });
    const delay = Number.isFinite(nearest)
      ? Math.min(MAX_SCAN_DELAY_MS, Math.max(1, nearest - now))
      : MAX_SCAN_DELAY_MS;
    this.#schedule(generation, delay);
  }

  async #claimAndDispatch(
    candidate: RepositoryJob,
    claimTime: number,
    generation: number,
    queuedJobs: number,
  ): Promise<boolean> {
    const occurrenceToken = this.#occurrenceToken();
    if (!OCCURRENCE_TOKEN.test(occurrenceToken)) {
      throw new Error("occurrence token generator must return 16 lowercase hex characters");
    }
    const dispatchJob =
      this.#dispatch.prepare === undefined
        ? candidate.job
        : await this.#dispatch.prepare(structuredClone(candidate.job));
    if (
      dispatchJob.id !== candidate.job.id ||
      dispatchJob.promptMode !== candidate.job.promptMode ||
      dispatchJob.kind !== candidate.job.kind
    ) {
      throw new Error("dispatch preparation may only resolve prompt content");
    }
    const envelope = envelopeFor(dispatchJob, occurrenceToken);
    const prepared = await this.#leader.createBarrierBeforeClaim(
      {
        taskId: candidate.job.id,
        occurrenceToken,
        envelopedPrompt: envelope,
        createdAt: claimTime,
      },
      async () => {
        if (!this.#isCurrent(generation)) return undefined;
        return candidate.repository.claimDue(claimTime, candidate.job.id, candidate.job);
      },
    );
    if (prepared === undefined) return false;

    const claimedEnvelope = envelopeFor(
      { ...prepared.result.claimedJob, prompt: dispatchJob.prompt },
      occurrenceToken,
    );
    if (claimedEnvelope !== envelope) {
      throw new Error("atomically claimed job does not match its dispatch envelope snapshot");
    }
    this.#active = {
      barrier: prepared.barrier,
      envelope: claimedEnvelope,
      observedInput: undefined,
      restored: false,
    };
    if (!this.#isCurrent(generation)) return true;
    const leading = await this.#leader.update(
      activity({ queuedWork: queuedJobs > 1, barrierActive: true }),
      this.#now(),
    );
    if (!this.#isCurrent(generation)) return true;
    if (!leading) {
      await this.#handleLeadershipLoss(prepared.barrier, queuedJobs, generation);
      return true;
    }

    try {
      this.#dispatch.send(claimedEnvelope);
    } catch (error) {
      this.#lastError = errorMessage(error);
    }
    this.#publishActive(prepared.barrier, Math.max(0, queuedJobs - 1));
    const untilQuarantine = prepared.barrier.createdAt + BARRIER_QUARANTINE_MS - this.#now();
    this.#schedule(generation, Math.min(MAX_SCAN_DELAY_MS, Math.max(1, untilQuarantine)));
    return true;
  }

  async #handleLeadershipLoss(
    barrier: DispatchBarrierV1,
    queuedJobs: number,
    generation: number,
  ): Promise<void> {
    let cleared = false;
    try {
      await this.#leader.clearUndispatchedBarrier(barrier.occurrenceToken);
      cleared = true;
    } catch (error) {
      this.#lastError = errorMessage(error);
      try {
        const current = await this.#store.readBarrier();
        cleared = current === undefined;
        this.#synchronizeBarrier(current);
      } catch (confirmationError) {
        this.#lastError = `${this.#lastError}; cleanup confirmation failed: ${errorMessage(confirmationError)}`;
      }
    }
    if (!this.#isCurrent(generation)) return;

    if (cleared) {
      this.#active = undefined;
      const remaining = Math.max(0, queuedJobs - 1);
      this.#publish({
        state: remaining === 0 ? "idle" : "waiting",
        started: true,
        queuedJobs: remaining,
        activeTaskId: null,
        nextWakeAt: null,
        unconfirmedDispatch: false,
        lastError: this.#lastError ?? null,
      });
      this.#schedule(generation, MAX_SCAN_DELAY_MS);
      return;
    }

    const current = this.#active?.barrier ?? barrier;
    this.#publishActive(current, Math.max(0, queuedJobs - 1));
    const untilQuarantine = current.createdAt + BARRIER_QUARANTINE_MS - this.#now();
    const delay =
      current.state === "pending"
        ? Math.min(MAX_SCAN_DELAY_MS, Math.max(1, untilQuarantine))
        : MAX_SCAN_DELAY_MS;
    this.#schedule(generation, delay);
  }

  async #listJobs(): Promise<RepositoryJob[]> {
    const lists = await Promise.all(this.#repositories.map((repository) => repository.list()));
    const result: RepositoryJob[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < lists.length; index += 1) {
      const repository = this.#repositories[index];
      if (repository === undefined) continue;
      for (const job of lists[index] ?? []) {
        if (ids.has(job.id)) throw new RepositoryCorruptionError(job.id);
        ids.add(job.id);
        result.push({ repository, job });
      }
    }
    return result.sort(compareJobs);
  }

  async #resumeDurableJobs(
    jobs: readonly RepositoryJob[],
    now: number,
    barrierTaskId: string | undefined,
  ): Promise<{ changed: boolean; deferred: boolean }> {
    let changed = false;
    let deferred = false;
    for (const { repository, job } of jobs) {
      if (!job.durable) continue;
      if (
        job.id === barrierTaskId &&
        job.kind === "wakeup" &&
        job.state === "awaiting_decision" &&
        job.expiresAt > now
      ) {
        deferred = true;
        continue;
      }
      const decision = resumeJob(job, now);
      if (!decision.changed) continue;
      await repository.update(job.id, (current) => resumeJob(current, now).persistedJob);
      changed = true;
    }
    return { changed, deferred };
  }

  async #removeExpiredWithoutDispatch(
    jobs: readonly RepositoryJob[],
    now: number,
  ): Promise<boolean> {
    let removed = false;
    for (const { repository, job } of jobs) {
      if (job.state === "paused_error") continue;
      const expiredWakeup = job.kind === "wakeup" && job.expiresAt <= now;
      const staleOneShot = job.kind === "cron" && !job.recurring && job.expiresAt < now;
      if (!expiredWakeup && !staleOneShot) continue;
      removed = (await repository.delete(job.id)) || removed;
    }
    return removed;
  }

  #synchronizeBarrier(barrier: DispatchBarrierV1 | undefined): void {
    if (barrier === undefined) {
      this.#active = undefined;
      return;
    }
    if (this.#active?.barrier.occurrenceToken === barrier.occurrenceToken) {
      this.#active.barrier = barrier;
      return;
    }
    this.#active = {
      barrier,
      envelope: undefined,
      observedInput: undefined,
      restored: true,
    };
  }

  #publishActive(barrier: DispatchBarrierV1 | undefined, queuedJobs: number): void {
    if (barrier === undefined) return;
    const now = this.#now();
    const unconfirmed =
      barrier.state === "pending" && classifyBarrier(barrier, now) === "quarantined";
    this.#publish({
      state: barrier.state === "running" ? "running" : unconfirmed ? "paused" : "pending",
      started: true,
      queuedJobs,
      activeTaskId: barrier.taskId,
      nextWakeAt: null,
      unconfirmedDispatch: unconfirmed,
      lastError: this.#lastError ?? null,
    });
  }

  #schedule(generation: number, delayMs: number): void {
    if (!this.#isCurrent(generation) || this.#fatalError !== undefined) return;
    this.#cancelTimer();
    const delay = Math.min(MAX_SCAN_DELAY_MS, Math.max(1, Math.ceil(delayMs)));
    const sequence = ++this.#timerSequence;
    const dueAt = this.#now() + delay;
    if (!Number.isSafeInteger(dueAt)) throw new RangeError("scheduler timer exceeds safe range");
    this.#timer = this.#clock.setTimer(delay, () => {
      if (sequence !== this.#timerSequence || !this.#isCurrent(generation)) return;
      this.#timer = undefined;
      void this.#enqueue(async () => {
        await this.#runScan(generation);
      });
    });
    this.#publish({ ...this.#status, nextWakeAt: dueAt });
  }

  #cancelTimer(): void {
    this.#timerSequence += 1;
    this.#timer?.cancel();
    this.#timer = undefined;
  }

  async #pause(error: unknown): Promise<void> {
    const message = errorMessage(error);
    this.#fatalError = message;
    this.#lastError = message;
    this.#cancelTimer();
    await this.#leader.release().catch(() => undefined);
    if (!this.#started) return;
    this.#publish({
      state: "paused",
      started: true,
      queuedJobs: this.#status.queuedJobs,
      activeTaskId: this.#active?.barrier.taskId ?? null,
      nextWakeAt: null,
      unconfirmedDispatch: this.#status.unconfirmedDispatch,
      lastError: message,
    });
  }

  #publish(status: SchedulerStatus): void {
    this.#status = status;
    const serialized = JSON.stringify(status);
    if (serialized === this.#lastPublished) return;
    this.#lastPublished = serialized;
    try {
      this.#events?.onState(structuredClone(status));
    } catch {
      // State listeners are observational and cannot control scheduler safety.
    }
  }
}
