import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { humanizeCron, nextOccurrence } from "../cron/schedule.js";
import { jitterFor } from "../cron/jitter.js";
import { validateCron } from "../cron/validate.js";
import { OnDemandLeader } from "../coordination/leader.js";
import {
  BarrierProofError,
  currentProcessIdentity,
  SessionStateStore,
  type ProcessIdentity,
  type TranscriptMessage,
} from "../coordination/state-store.js";
import { newJobId } from "../domain/ids.js";
import type { DispatchBarrierV1, SchedulerJob } from "../domain/types.js";
import { buildSelfPacedPrompt, scheduleWakeup } from "../loop/controller.js";
import type { ScheduleWakeupInput, WakeupResult } from "../loop/controller.js";
import { CompositeTaskRepository } from "../repositories/composite.js";
import {
  RepositoryConflictError,
  RepositoryCorruptionError,
  type TaskRepository,
} from "../repositories/contracts.js";
import { FileTaskRepository, type RepairResult } from "../repositories/file.js";
import { MemoryTaskRepository } from "../repositories/memory.js";
import { advanceJob, resumeJob } from "../scheduler/advance.js";
import { SchedulerEngine, type SchedulerStatus } from "../scheduler/engine.js";
import { PiDispatchPort, matchesDispatchBarrier } from "./dispatch.js";
import {
  cronCreateDetails,
  type CronCreateDetails,
  type CronDeleteDetails,
  cronListDetails,
  type CronListDetails,
  statusText,
} from "./render.js";
import type { CronCreateInput, LoopToolRuntime } from "./tools.js";

const STATUS_KEY = "pi-loop";
const JOB_ID = /^[0-9a-f]{8}$/;
const MAX_CRON_BYTES = 256;
const MAX_PROMPT_BYTES = 25_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;

export interface CreateCommandLoopInput {
  readonly kind: "fixed" | "self-paced";
  readonly cron?: string;
  readonly scheduleLabel?: string;
  readonly promptMode: "inline" | "maintenance";
  readonly prompt: string;
}

export interface CreateCommandLoopResult {
  readonly job: SchedulerJob;
  readonly scheduleLabel: string;
  readonly warning: string | undefined;
}

export interface LoopCommandRuntime {
  assertContext(ctx: ExtensionContext): void;
  createCommandLoop(input: CreateCommandLoopInput): Promise<CreateCommandLoopResult>;
  rawJobs(): Promise<SchedulerJob[]>;
  deleteJob(id: string): Promise<CronDeleteDetails>;
  schedulerStatus(): SchedulerStatus;
  statusSummary(): Promise<string>;
  repairPreview(): Promise<RepairResult>;
  repair(): Promise<RepairResult>;
}

interface RuntimeIdentity {
  readonly projectDir: string;
  readonly contextProjectDir: string;
  readonly sessionId: string;
  readonly sessionFile: string | null;
  readonly contextSessionFile: string | null;
  readonly agentDir: string;
  readonly projectTrusted: boolean;
}

interface ActiveIteration {
  readonly jobId: string;
  readonly occurrenceToken: string;
  readonly iterationStartedAt: number;
  readonly repository: TaskRepository;
}

function validateTimestamp(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${field} is outside timestamp range`);
  return value;
}

function addTimestamp(value: number, delta: number, field: string): number {
  return validateTimestamp(value + delta, field);
}

function assertPlainObject(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} input must be an object`);
  }
}

function assertAllowedFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  name: string,
): void {
  const permitted = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !permitted.has(key));
  if (unknown !== undefined) throw new TypeError(`${name} input contains unknown field ${unknown}`);
}

function assertBoundedPrompt(prompt: unknown, allowEmpty: boolean): asserts prompt is string {
  if (typeof prompt !== "string") throw new TypeError("prompt must be a string");
  if (!allowEmpty && prompt.length === 0) throw new TypeError("prompt must be nonempty");
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) {
    throw new RangeError(`prompt must not exceed ${MAX_PROMPT_BYTES.toLocaleString()} UTF-8 bytes`);
  }
}

function validateCreateInput(input: CronCreateInput): Required<CronCreateInput> {
  assertPlainObject(input, "CronCreate");
  assertAllowedFields(input, ["cron", "prompt", "recurring", "durable"], "CronCreate");
  if (typeof input.cron !== "string") throw new TypeError("cron must be a string");
  if (Buffer.byteLength(input.cron, "utf8") > MAX_CRON_BYTES) {
    throw new RangeError(`cron must not exceed ${MAX_CRON_BYTES} UTF-8 bytes`);
  }
  assertBoundedPrompt(input.prompt, false);
  if (input.recurring !== undefined && typeof input.recurring !== "boolean") {
    throw new TypeError("recurring must be a boolean");
  }
  if (input.durable !== undefined && typeof input.durable !== "boolean") {
    throw new TypeError("durable must be a boolean");
  }
  return {
    cron: input.cron,
    prompt: input.prompt,
    recurring: input.recurring ?? true,
    durable: input.durable ?? false,
  };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

/**
 * Canonicalizes an absolute directory path without requiring it to exist.
 *
 * Pi names a new session's file before it creates the session directory, so a
 * brand-new session legitimately points below a directory that does not exist
 * yet. Walk up to the nearest existing ancestor, canonicalize that, then rejoin
 * the absent components; the session file itself is checked by the caller.
 */
async function canonicalizeDirectory(path: string): Promise<string> {
  const absent: string[] = [];
  let candidate = path;
  for (;;) {
    try {
      await lstat(candidate);
      return join(await realpath(candidate), ...absent);
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      absent.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

async function canonicalSessionFile(path: string): Promise<string> {
  const canonicalPath = join(await canonicalizeDirectory(dirname(path)), basename(path));
  let stat: Stats;
  try {
    stat = await lstat(canonicalPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return canonicalPath;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error("Pi session file must not be a symbolic link");
  if (!stat.isFile()) throw new Error("Pi session file must be a regular file");
  const resolvedFile = await realpath(canonicalPath);
  if (resolvedFile !== canonicalPath) {
    throw new Error("Pi session file must have a canonical final path");
  }
  return canonicalPath;
}

function messageContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const text: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const candidate = part as Record<string, unknown>;
    if (candidate.type === "text" && typeof candidate.text === "string") {
      text.push(candidate.text);
    }
  }
  return text.join("");
}

function recoveryTranscript(branch: readonly unknown[]): TranscriptMessage[] {
  const transcript: TranscriptMessage[] = [];
  for (const entry of branch) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const rawMessage = record.message ?? record;
    if (typeof rawMessage !== "object" || rawMessage === null) continue;
    const message = rawMessage as Record<string, unknown>;
    if (message.role === "user") {
      transcript.push({ role: "user", content: messageContentText(message.content) });
      continue;
    }
    if (message.role !== "assistant") continue;
    const terminal = ["stop", "length", "error", "aborted"].includes(
      typeof message.stopReason === "string" ? message.stopReason : "",
    );
    transcript.push({
      role: "assistant",
      content: messageContentText(message.content),
      terminal,
    });
  }
  return transcript;
}

async function recoverBarrier(
  store: SessionStateStore,
  barrier: DispatchBarrierV1,
  ctx: ExtensionContext,
  owner: ProcessIdentity,
): Promise<void> {
  if (ctx.isIdle()) {
    try {
      await store.clearBarrier(barrier.occurrenceToken, {
        kind: "terminal-transcript",
        piIdle: true,
        messages: recoveryTranscript(ctx.sessionManager.getBranch()),
      });
      return;
    } catch (error) {
      if (!(error instanceof BarrierProofError)) throw error;
    }
  }

  try {
    await store.clearBarrier(barrier.occurrenceToken, {
      kind: "dead-owner",
      requester: owner,
    });
  } catch (error) {
    if (!(error instanceof BarrierProofError)) throw error;
  }
}

async function canonicalIdentity(ctx: ExtensionContext): Promise<RuntimeIdentity> {
  const projectDir = await realpath(ctx.cwd);
  const configuredAgentDir = getAgentDir();
  const agentDir = await realpath(configuredAgentDir);
  const rawSessionFile = ctx.sessionManager.getSessionFile();
  const sessionFile =
    rawSessionFile === undefined ? null : await canonicalSessionFile(rawSessionFile);
  const sessionId = ctx.sessionManager.getSessionId();
  if (sessionId.length === 0) throw new Error("Pi session ID must be nonempty");
  return {
    projectDir,
    contextProjectDir: resolve(ctx.cwd),
    sessionId,
    sessionFile,
    contextSessionFile: rawSessionFile === undefined ? null : resolve(rawSessionFile),
    agentDir,
    projectTrusted: ctx.isProjectTrusted(),
  };
}

export class LoopRuntime implements LoopToolRuntime, LoopCommandRuntime {
  readonly #identity: RuntimeIdentity;
  readonly #memory: MemoryTaskRepository;
  readonly #durable: FileTaskRepository | undefined;
  readonly #composite: CompositeTaskRepository | undefined;
  readonly #store: SessionStateStore;
  readonly #engine: SchedulerEngine;
  #context: ExtensionContext | undefined;
  #activeIteration: ActiveIteration | undefined;
  #stopped = false;
  #statusSequence = 0;
  #statusOperations: Promise<void> = Promise.resolve();

  private constructor(
    ctx: ExtensionContext,
    identity: RuntimeIdentity,
    memory: MemoryTaskRepository,
    durable: FileTaskRepository | undefined,
    store: SessionStateStore,
    engine: SchedulerEngine,
  ) {
    this.#context = ctx;
    this.#identity = identity;
    this.#memory = memory;
    this.#durable = durable;
    this.#composite =
      durable === undefined ? undefined : new CompositeTaskRepository(memory, durable);
    this.#store = store;
    this.#engine = engine;
  }

  static async create(pi: ExtensionAPI, ctx: ExtensionContext): Promise<LoopRuntime> {
    const identity = await canonicalIdentity(ctx);
    const memory = new MemoryTaskRepository(advanceJob);
    const durable =
      identity.sessionFile !== null && identity.projectTrusted
        ? new FileTaskRepository({
            projectDir: identity.projectDir,
            sessionId: identity.sessionId,
            sessionFile: identity.sessionFile,
            advance: advanceJob,
          })
        : undefined;
    const store = new SessionStateStore({
      agentDir: identity.agentDir,
      sessionId: identity.sessionId,
      sessionFile: identity.sessionFile,
    });
    const owner = currentProcessIdentity();
    const restoredBarrier = await store.readBarrier();
    if (restoredBarrier !== undefined) {
      await recoverBarrier(store, restoredBarrier, ctx, owner);
    }
    const leader = new OnDemandLeader({ store, owner });
    const dispatch = new PiDispatchPort(pi, {
      projectDir: identity.projectDir,
      projectTrusted: identity.projectTrusted,
      agentDir: identity.agentDir,
    });
    let runtime: LoopRuntime | undefined;
    const repositories: TaskRepository[] = durable === undefined ? [memory] : [memory, durable];
    const engine = new SchedulerEngine({
      repositories,
      store,
      leader,
      dispatch,
      isIdle: () => (runtime === undefined ? false : (runtime.#context?.isIdle() ?? false)),
      events: {
        onState(status) {
          if (runtime !== undefined) runtime.#queueStatus(status);
        },
      },
    });
    runtime = new LoopRuntime(ctx, identity, memory, durable, store, engine);
    await engine.start();
    await runtime.#publishStatus(engine.status());
    return runtime;
  }

  assertContext(ctx: ExtensionContext): void {
    if (this.#stopped || this.#context === undefined)
      throw new Error("pi-loop session runtime is not active");
    const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
    if (
      ctx.sessionManager.getSessionId() !== this.#identity.sessionId ||
      (sessionFile === null ? null : resolve(sessionFile)) !== this.#identity.contextSessionFile ||
      resolve(ctx.cwd) !== this.#identity.contextProjectDir
    ) {
      throw new Error("pi-loop rejected a stale session context");
    }
  }

  refreshContext(ctx: ExtensionContext): void {
    this.assertContext(ctx);
    this.#context = ctx;
    this.#queueStatus(this.#engine.status());
  }

  async createCron(input: CronCreateInput): Promise<CronCreateDetails> {
    const validated = validateCreateInput(input);
    if (validated.durable) this.#assertDurableAvailable();
    const now = validateTimestamp(Date.now(), "creation time");
    const cron = validateCron(validated.cron);
    const nextScheduledAt = nextOccurrence(cron, now);
    const followingAt = nextOccurrence(cron, nextScheduledAt);
    const job = await this.#createJob({
      repository: validated.durable ? (this.#durable as FileTaskRepository) : this.#memory,
      kind: "cron",
      promptMode: "inline",
      prompt: validated.prompt,
      cron: cron.expression,
      recurring: validated.recurring,
      createdAt: now,
      nextScheduledAt,
      jitterMs: (id) => jitterFor(id, validated.recurring, nextScheduledAt, followingAt),
      expiresAt: validated.recurring
        ? addTimestamp(now, SEVEN_DAYS_MS, "cron expiry")
        : addTimestamp(nextScheduledAt, SEVEN_DAYS_MS, "one-shot expiry"),
    });
    await this.#engine.rescan();
    return cronCreateDetails(job);
  }

  async listJobs(): Promise<CronListDetails> {
    return cronListDetails(await this.rawJobs(), this.#engine.status());
  }

  async rawJobs(): Promise<SchedulerJob[]> {
    if (this.#composite === undefined) return this.#memory.list();
    return this.#composite.list();
  }

  async deleteJob(id: string): Promise<CronDeleteDetails> {
    if (!JOB_ID.test(id)) throw new TypeError("id must be eight lowercase hexadecimal characters");
    const deleted =
      this.#composite === undefined
        ? await this.#memory.delete(id)
        : await this.#composite.delete(id);
    await this.#engine.rescan();
    this.#queueStatus(this.#engine.status());
    return { id, deleted };
  }

  async scheduleWakeup(input: ScheduleWakeupInput): Promise<WakeupResult> {
    const active = this.#activeIteration;
    if (active === undefined) {
      throw new Error("ScheduleWakeup is valid only during an active self-paced run");
    }
    const result = await scheduleWakeup(input, {
      jobId: active.jobId,
      iterationStartedAt: active.iterationStartedAt,
      repository: active.repository,
      now: Date.now,
      rescan: () => this.#engine.rescan(),
    });
    this.#queueStatus(this.#engine.status());
    return result;
  }

  async createCommandLoop(input: CreateCommandLoopInput): Promise<CreateCommandLoopResult> {
    assertBoundedPrompt(input.prompt, input.promptMode === "maintenance");
    if (input.promptMode === "maintenance" && input.prompt !== "") {
      throw new TypeError("maintenance jobs must store an empty prompt");
    }
    const now = validateTimestamp(Date.now(), "creation time");
    if (this.#identity.sessionFile !== null && this.#durable === undefined) {
      throw new Error("/loop requires project trust to create its default durable job");
    }
    const durable = this.#durable !== undefined;
    const repository = durable ? this.#durable : this.#memory;
    const warning = durable
      ? undefined
      : "This Pi session is ephemeral; the loop is session-only and will not survive reload or exit.";

    let job: SchedulerJob;
    let scheduleLabel: string;
    if (input.kind === "fixed") {
      if (input.cron === undefined) throw new TypeError("fixed loop requires a cron expression");
      const cron = validateCron(input.cron);
      job = await this.#createJob({
        repository,
        kind: "cron",
        promptMode: input.promptMode,
        prompt: input.prompt,
        cron: cron.expression,
        recurring: true,
        createdAt: now,
        nextScheduledAt: now,
        jitterMs: 0,
        expiresAt: addTimestamp(now, SEVEN_DAYS_MS, "loop expiry"),
      });
      scheduleLabel = input.scheduleLabel ?? humanizeCron(cron);
    } else {
      job = await this.#createJob({
        repository,
        kind: "wakeup",
        promptMode: input.promptMode,
        prompt: input.prompt,
        cron: null,
        recurring: true,
        createdAt: now,
        nextScheduledAt: now,
        jitterMs: 0,
        expiresAt: addTimestamp(now, SEVEN_DAYS_MS, "loop expiry"),
      });
      scheduleLabel = "self-paced";
    }
    await this.#engine.rescan();
    return { job, scheduleLabel, warning };
  }

  schedulerStatus(): SchedulerStatus {
    return this.#engine.status();
  }

  async statusSummary(): Promise<string> {
    return statusText(await this.rawJobs(), this.#engine.status());
  }

  async repairPreview(): Promise<RepairResult> {
    this.#assertDurableAvailable();
    return (this.#durable as FileTaskRepository).repairFromBackup(false);
  }

  async repair(): Promise<RepairResult> {
    this.#assertDurableAvailable();
    const result = await (this.#durable as FileTaskRepository).repairFromBackup(true);
    await this.#engine.rescan();
    return result;
  }

  async onInput(ctx: ExtensionContext, source: string, text: string): Promise<void> {
    this.assertContext(ctx);
    await this.#engine.onInput({ source, text });
  }

  async onBeforeAgentStart(
    ctx: ExtensionContext,
    prompt: string,
  ): Promise<{ message: { customType: string; content: string; display: false } } | undefined> {
    this.assertContext(ctx);
    await this.#engine.onBeforeAgentStart(prompt);
    const barrier = await this.#store.readBarrier();
    if (barrier?.state !== "running" || !matchesDispatchBarrier(barrier, prompt)) return undefined;
    const located = await this.#repositoryForJob(barrier.taskId);
    if (located === undefined) return undefined;
    const job = await located.get(barrier.taskId);
    if (
      job?.kind !== "wakeup" ||
      job.state !== "awaiting_decision" ||
      job.iterationStartedAt === null
    ) {
      return undefined;
    }
    this.#activeIteration = {
      jobId: job.id,
      occurrenceToken: barrier.occurrenceToken,
      iterationStartedAt: job.iterationStartedAt,
      repository: located,
    };
    const content = buildSelfPacedPrompt("", job.id).trim();
    return {
      message: {
        customType: "pi-loop-self-paced-controller",
        content,
        display: false,
      },
    };
  }

  async onAgentSettled(ctx: ExtensionContext): Promise<void> {
    this.assertContext(ctx);
    const active = this.#activeIteration;
    await this.#engine.onAgentSettled(ctx.sessionManager.getBranch());
    if (active === undefined) return;
    const barrier = await this.#store.readBarrier();
    if (barrier?.occurrenceToken === active.occurrenceToken) return;

    const now = validateTimestamp(Date.now(), "settlement time");
    await active.repository.update(active.jobId, (job) => {
      if (
        job.kind !== "wakeup" ||
        job.state !== "awaiting_decision" ||
        job.iterationStartedAt !== active.iterationStartedAt
      ) {
        return job;
      }
      return resumeJob(job, now).persistedJob;
    });
    this.#activeIteration = undefined;
    await this.#engine.rescan();
  }

  async shutdown(ctx?: ExtensionContext): Promise<void> {
    if (this.#stopped) {
      ctx?.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    this.#stopped = true;
    this.#statusSequence += 1;
    this.#activeIteration = undefined;
    const retained = this.#context;
    this.#context = undefined;
    await this.#engine.stop();
    await this.#statusOperations;
    retained?.ui.setStatus(STATUS_KEY, undefined);
    if (ctx !== undefined && ctx !== retained) ctx.ui.setStatus(STATUS_KEY, undefined);
  }

  async #createJob(input: {
    repository: TaskRepository;
    kind: SchedulerJob["kind"];
    promptMode: SchedulerJob["promptMode"];
    prompt: string;
    cron: string | null;
    recurring: boolean;
    createdAt: number;
    nextScheduledAt: number;
    jitterMs: number | ((id: string) => number);
    expiresAt: number;
  }): Promise<SchedulerJob> {
    await this.#store.readBarrier();
    const existing = new Set((await this.rawJobs()).map(({ id }) => id));
    for (;;) {
      const id = newJobId(existing);
      const jitterMs = typeof input.jitterMs === "number" ? input.jitterMs : input.jitterMs(id);
      const nextRunAt = addTimestamp(input.nextScheduledAt, jitterMs, "next run");
      const job: SchedulerJob = {
        id,
        sessionId: this.#identity.sessionId,
        sessionFile: this.#identity.sessionFile,
        kind: input.kind,
        promptMode: input.promptMode,
        prompt: input.prompt,
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
        nextScheduledAt: input.nextScheduledAt,
        nextRunAt,
        lastRunAt: null,
        runCount: 0,
        jitterMs,
        state: "scheduled",
        iterationStartedAt: null,
        lastError: null,
        cron: input.cron,
        recurring: input.recurring,
        wakeupReason: null,
        fallbackCount: 0,
        durable: input.repository === this.#durable,
      };
      try {
        await input.repository.create(job);
        return job;
      } catch (error) {
        if (!(error instanceof RepositoryConflictError)) throw error;
        existing.add(id);
      }
    }
  }

  async #repositoryForJob(id: string): Promise<TaskRepository | undefined> {
    const [memory, durable] = await Promise.all([
      this.#memory.get(id),
      this.#durable?.get(id) ?? Promise.resolve(undefined),
    ]);
    if (memory !== undefined && durable !== undefined) throw new RepositoryCorruptionError(id);
    if (memory !== undefined) return this.#memory;
    return durable === undefined ? undefined : this.#durable;
  }

  #assertDurableAvailable(): void {
    if (this.#identity.sessionFile === null) {
      throw new Error("durable jobs require a persisted session");
    }
    if (!this.#identity.projectTrusted || this.#durable === undefined) {
      throw new Error("durable jobs require a trusted project");
    }
  }

  #queueStatus(status: SchedulerStatus): void {
    this.#statusOperations = this.#statusOperations
      .then(() => this.#publishStatus(status))
      .catch(() => undefined);
  }

  async #publishStatus(status: SchedulerStatus): Promise<void> {
    const sequence = ++this.#statusSequence;
    const context = this.#context;
    if (this.#stopped || context === undefined) return;
    let text: string;
    try {
      text = statusText(await this.rawJobs(), status);
    } catch (error) {
      text = `pi-loop · ${status.state} · error: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (this.#stopped || sequence !== this.#statusSequence || this.#context !== context) return;
    context.ui.setStatus(STATUS_KEY, text);
  }
}
