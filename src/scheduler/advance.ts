import type { SchedulerJob } from "../domain/types.js";
import type { AdvanceResult } from "../repositories/contracts.js";
import { jitterFor } from "../cron/jitter.js";
import { nextOccurrence } from "../cron/schedule.js";
import type { ValidatedCron } from "../cron/validate.js";

export const WAKEUP_FALLBACK_MS = 1_200_000;
const MAX_ERROR_BYTES = 2_000;

export interface ResumeResult {
  readonly persistedJob: SchedulerJob | null;
  readonly changed: boolean;
}

function assertClaimTime(claimTime: number): void {
  if (!Number.isSafeInteger(claimTime) || claimTime < 0) {
    throw new RangeError("claim time must be a non-negative safe integer");
  }
}

function cronExpression(job: SchedulerJob): ValidatedCron {
  if (job.cron === null || job.cron.length === 0) {
    throw new Error("cron job has no expression");
  }
  return { expression: job.cron };
}

function boundedError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const bytes = Buffer.from(message, "utf8");
  if (bytes.byteLength <= MAX_ERROR_BYTES) return message || "schedule advancement failed";
  return bytes
    .subarray(0, MAX_ERROR_BYTES)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
}

function incrementedRun(job: SchedulerJob, claimTime: number): SchedulerJob {
  const runCount = job.runCount + 1;
  if (!Number.isSafeInteger(runCount)) throw new RangeError("job run count exceeds safe range");
  return { ...job, lastRunAt: claimTime, runCount };
}

function nextRecurringJob(job: SchedulerJob, after: number): SchedulerJob {
  const cron = cronExpression(job);
  const nextScheduledAt = nextOccurrence(cron, after);
  const followingAt = nextOccurrence(cron, nextScheduledAt);
  const jitterMs = jitterFor(job.id, true, nextScheduledAt, followingAt);
  const nextRunAt = nextScheduledAt + jitterMs;
  if (!Number.isSafeInteger(nextRunAt)) {
    throw new RangeError("next jittered run exceeds safe time range");
  }
  return { ...job, nextScheduledAt, nextRunAt, jitterMs };
}

export function advanceJob(job: SchedulerJob, claimTime: number): AdvanceResult {
  assertClaimTime(claimTime);
  const claimedJob = incrementedRun(job, claimTime);

  if (job.kind === "wakeup") {
    const awaitingDecision: SchedulerJob = {
      ...claimedJob,
      state: "awaiting_decision",
      iterationStartedAt: claimTime,
      lastError: null,
    };
    return {
      claimedJob: awaitingDecision,
      persistedJob: awaitingDecision,
      dispatchPromptMode: job.promptMode,
    };
  }

  if (!job.recurring) {
    return { claimedJob, persistedJob: null, dispatchPromptMode: job.promptMode };
  }

  if (job.expiresAt <= claimTime) {
    const finalClaim: SchedulerJob = {
      ...claimedJob,
      nextScheduledAt: claimTime,
      nextRunAt: claimTime,
      jitterMs: 0,
    };
    return { claimedJob: finalClaim, persistedJob: null, dispatchPromptMode: job.promptMode };
  }

  try {
    return {
      claimedJob,
      persistedJob: nextRecurringJob(claimedJob, claimTime),
      dispatchPromptMode: job.promptMode,
    };
  } catch (error) {
    return {
      claimedJob,
      persistedJob: {
        ...claimedJob,
        state: "paused_error",
        iterationStartedAt: null,
        lastError: boundedError(error),
      },
      dispatchPromptMode: job.promptMode,
    };
  }
}

export function resumeJob(job: SchedulerJob, now: number): ResumeResult {
  assertClaimTime(now);

  if (job.state === "paused_error") return { persistedJob: job, changed: false };

  if (job.kind === "wakeup") {
    if (job.expiresAt <= now) return { persistedJob: null, changed: true };
    if (job.state !== "awaiting_decision") return { persistedJob: job, changed: false };
    if (job.fallbackCount === 1) return { persistedJob: null, changed: true };
    if (job.iterationStartedAt === null) {
      throw new Error("awaiting wakeup has no iteration start");
    }
    const nextScheduledAt = job.iterationStartedAt + WAKEUP_FALLBACK_MS;
    if (!Number.isSafeInteger(nextScheduledAt)) {
      throw new RangeError("fallback wakeup exceeds safe time range");
    }
    return {
      persistedJob: {
        ...job,
        state: "scheduled",
        iterationStartedAt: null,
        nextScheduledAt,
        nextRunAt: nextScheduledAt,
        jitterMs: 0,
        fallbackCount: 1,
      },
      changed: true,
    };
  }

  if (!job.recurring) {
    return now > job.expiresAt
      ? { persistedJob: null, changed: true }
      : { persistedJob: job, changed: false };
  }
  if (job.expiresAt <= now || job.nextRunAt > now) {
    return { persistedJob: job, changed: false };
  }

  try {
    return { persistedJob: nextRecurringJob(job, now), changed: true };
  } catch (error) {
    return {
      persistedJob: {
        ...job,
        state: "paused_error",
        iterationStartedAt: null,
        lastError: boundedError(error),
      },
      changed: true,
    };
  }
}
