import type { SchedulerJob } from "../domain/types.js";
import type { TaskRepository } from "../repositories/contracts.js";

const MIN_WAKEUP_DELAY_SECONDS = 60;
const MAX_WAKEUP_DELAY_SECONDS = 3_600;
const MAX_PROMPT_BYTES = 25_000;
const MAX_REASON_BYTES = 2_000;

export interface ScheduleWakeupInput {
  readonly delaySeconds?: number;
  readonly reason?: string;
  readonly prompt?: string;
  readonly stop?: boolean;
}

export interface ActiveScheduledRun {
  readonly jobId: string;
  readonly iterationStartedAt: number;
  readonly repository: TaskRepository;
  readonly now: () => number;
  readonly rescan: () => Promise<void>;
}

export type WakeupResult =
  | {
      readonly decision: "scheduled";
      readonly jobId: string;
      readonly delaySeconds: number;
      readonly nextRunAt: number;
      readonly promptReplaced: boolean;
      readonly reason: string | null;
      readonly alreadyRecorded: boolean;
    }
  | {
      readonly decision: "stopped";
      readonly jobId: string;
      readonly reason: string | null;
      readonly alreadyRecorded: boolean;
    };

type RecordedWakeupResult =
  | {
      readonly decision: "scheduled";
      readonly jobId: string;
      readonly delaySeconds: number;
      readonly nextRunAt: number;
      readonly promptReplaced: boolean;
      readonly reason: string | null;
    }
  | {
      readonly decision: "stopped";
      readonly jobId: string;
      readonly reason: string | null;
    };

const decisions = new WeakMap<TaskRepository, Map<string, Promise<RecordedWakeupResult>>>();

function decisionIdentity(activeRun: ActiveScheduledRun): string {
  return `${activeRun.jobId}:${activeRun.iterationStartedAt}`;
}

function repositoryDecisions(
  repository: TaskRepository,
): Map<string, Promise<RecordedWakeupResult>> {
  const existing = decisions.get(repository);
  if (existing !== undefined) return existing;
  const created = new Map<string, Promise<RecordedWakeupResult>>();
  decisions.set(repository, created);
  return created;
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function validateBoundedString(
  field: string,
  value: unknown,
  maxBytes: number,
): asserts value is string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  if (utf8Bytes(value) > maxBytes) {
    throw new RangeError(`${field} must not exceed ${maxBytes.toLocaleString()} UTF-8 bytes`);
  }
}

function validateInput(input: ScheduleWakeupInput): void {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError("ScheduleWakeup input must be an object");
  }
  const allowedFields = new Set(["delaySeconds", "reason", "prompt", "stop"]);
  const unknownField = Object.keys(input).find((field) => !allowedFields.has(field));
  if (unknownField !== undefined) {
    throw new TypeError(`ScheduleWakeup input contains unknown field ${unknownField}`);
  }
  validateBoundedString("reason", input.reason, MAX_REASON_BYTES);
  validateBoundedString("prompt", input.prompt, MAX_PROMPT_BYTES);

  if (input.stop !== undefined && input.stop !== true) {
    throw new TypeError("stop must be true when supplied");
  }
  const hasDelay = input.delaySeconds !== undefined;
  const stops = input.stop === true;
  if (hasDelay === stops) {
    throw new TypeError("ScheduleWakeup requires exactly one of delaySeconds or stop: true");
  }
  if (stops) {
    if (input.prompt !== undefined) throw new TypeError("prompt requires delaySeconds");
    return;
  }

  if (!Number.isInteger(input.delaySeconds)) {
    throw new TypeError("delaySeconds must be an integer");
  }
  if (
    (input.delaySeconds ?? 0) < MIN_WAKEUP_DELAY_SECONDS ||
    (input.delaySeconds ?? 0) > MAX_WAKEUP_DELAY_SECONDS
  ) {
    throw new RangeError("delaySeconds must be an integer from 60 through 3600");
  }
  if (input.prompt !== undefined && input.prompt.length === 0) {
    throw new TypeError("prompt must be nonempty when supplied");
  }
}

function assertTimestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("ScheduleWakeup clock must return a non-negative safe integer");
  }
}

function matchesActiveIteration(job: SchedulerJob, activeRun: ActiveScheduledRun): boolean {
  return (
    job.id === activeRun.jobId &&
    job.kind === "wakeup" &&
    job.state === "awaiting_decision" &&
    job.iterationStartedAt === activeRun.iterationStartedAt
  );
}

async function recordDecision(
  input: ScheduleWakeupInput,
  activeRun: ActiveScheduledRun,
): Promise<RecordedWakeupResult> {
  let matched = false;
  let result: RecordedWakeupResult | undefined;

  if (input.stop === true) {
    await activeRun.repository.update(activeRun.jobId, (job) => {
      if (!matchesActiveIteration(job, activeRun)) return job;
      matched = true;
      result = {
        decision: "stopped",
        jobId: activeRun.jobId,
        reason: input.reason ?? null,
      };
      return null;
    });
  } else {
    const delaySeconds = input.delaySeconds;
    if (delaySeconds === undefined) throw new Error("validated delay is missing");
    const decisionAt = activeRun.now();
    assertTimestamp(decisionAt);
    const nextRunAt = decisionAt + delaySeconds * 1_000;
    assertTimestamp(nextRunAt);

    await activeRun.repository.update(activeRun.jobId, (job) => {
      if (!matchesActiveIteration(job, activeRun)) return job;
      matched = true;
      result = {
        decision: "scheduled",
        jobId: activeRun.jobId,
        delaySeconds,
        nextRunAt,
        promptReplaced: input.prompt !== undefined,
        reason: input.reason ?? null,
      };
      return {
        ...job,
        state: "scheduled",
        iterationStartedAt: null,
        nextScheduledAt: nextRunAt,
        nextRunAt,
        jitterMs: 0,
        wakeupReason: input.reason ?? null,
        fallbackCount: 0,
        ...(input.prompt === undefined
          ? {}
          : { promptMode: "inline" as const, prompt: input.prompt }),
      };
    });
  }

  if (!matched || result === undefined) {
    throw new Error("ScheduleWakeup is valid only during the matching active self-paced run");
  }
  await activeRun.rescan();
  return result;
}

/** Records the first valid decision made by one active self-paced iteration. */
export async function scheduleWakeup(
  input: ScheduleWakeupInput,
  activeRun: ActiveScheduledRun,
): Promise<WakeupResult> {
  validateInput(input);
  const repositoryRegistry = repositoryDecisions(activeRun.repository);
  const identity = decisionIdentity(activeRun);
  const recorded = repositoryRegistry.get(identity);
  if (recorded !== undefined) {
    return { ...(await recorded), alreadyRecorded: true } as WakeupResult;
  }

  const decision = recordDecision(input, activeRun);
  repositoryRegistry.set(identity, decision);
  try {
    const result = await decision;
    const jobPrefix = `${activeRun.jobId}:`;
    for (const key of repositoryRegistry.keys()) {
      if (key !== identity && key.startsWith(jobPrefix)) repositoryRegistry.delete(key);
    }
    return { ...result, alreadyRecorded: false } as WakeupResult;
  } catch (error) {
    if (repositoryRegistry.get(identity) === decision) repositoryRegistry.delete(identity);
    if (repositoryRegistry.size === 0) decisions.delete(activeRun.repository);
    throw error;
  }
}

/**
 * Returns the per-turn prompt used for a self-paced iteration. The returned
 * controller text is deliberately not suitable for storing back on the job.
 */
export function buildSelfPacedPrompt(prompt: string, jobId: string): string {
  return `${prompt}\n\n[pi-loop self-paced controller for task ${jobId}]\nThese controller instructions apply only to this model turn. Before ending the turn, make exactly one ScheduleWakeup decision. Its exact input schema is { delaySeconds?: number; reason?: string; prompt?: string; stop?: boolean }. Either call ScheduleWakeup with delaySeconds as an integer from 60 through 3600 (a non-executable status reason and replacement prompt are optional), or call ScheduleWakeup with { stop: true } (an optional reason is allowed). Do not make both decisions. If no valid decision is made, pi-loop applies its omission fallback policy.`;
}
