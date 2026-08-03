import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { LoopValidationError } from "./errors.js";
import type { DispatchBarrierV1, LeaseV1, TaskFileV1 } from "./types.js";

const JOB_ID = /^[0-9a-f]{8}$/;
const OWNER_TOKEN = /^[0-9a-f]{32}$/;
const OCCURRENCE_TOKEN = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const nonNegativeSafeInteger = z.number().int().safe().nonnegative();
const positiveSafeInteger = z.number().int().safe().positive();
const safeInteger = z.number().int().safe();
const timestamp = nonNegativeSafeInteger;

function byteLimitedString(maxBytes: number) {
  return z.string().refine((value) => Buffer.byteLength(value, "utf8") <= maxBytes, {
    message: `must not exceed ${maxBytes} UTF-8 bytes`,
  });
}

const nonEmptyString = z.string().min(1);
const canonicalAbsolutePath = z
  .string()
  .min(1)
  .refine((value) => isAbsolute(value) && resolve(value) === value, {
    message: "must be an absolute canonical path",
  });

const durableJobSchema = z
  .object({
    id: z.string().regex(JOB_ID),
    sessionId: nonEmptyString,
    sessionFile: canonicalAbsolutePath,
    kind: z.enum(["cron", "wakeup"]),
    promptMode: z.enum(["inline", "maintenance"]),
    prompt: byteLimitedString(25_000),
    createdAt: timestamp,
    expiresAt: timestamp,
    nextScheduledAt: timestamp,
    nextRunAt: timestamp,
    lastRunAt: timestamp.nullable(),
    runCount: nonNegativeSafeInteger,
    jitterMs: safeInteger,
    state: z.enum(["scheduled", "awaiting_decision", "paused_error"]),
    iterationStartedAt: timestamp.nullable(),
    lastError: byteLimitedString(2_000).nullable(),
    cron: byteLimitedString(256).nullable(),
    recurring: z.boolean(),
    wakeupReason: byteLimitedString(2_000).nullable(),
    fallbackCount: z.union([z.literal(0), z.literal(1)]),
  })
  .strict()
  .superRefine((job, context) => {
    if (job.promptMode === "inline" && job.prompt.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prompt"],
        message: "must be nonempty for inline jobs",
      });
    }
    if (job.promptMode === "maintenance" && job.prompt !== "") {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prompt"],
        message: "must be empty for maintenance jobs",
      });
    }

    if (job.kind === "cron") {
      if (job.cron === null || job.cron.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cron"],
          message: "must be a nonempty expression for cron jobs",
        });
      }
      if (job.iterationStartedAt !== null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["iterationStartedAt"],
          message: "must be null for cron jobs",
        });
      }
      if (job.state === "awaiting_decision") {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["state"],
          message: "cron jobs cannot await a decision",
        });
      }
    } else {
      if (job.cron !== null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cron"],
          message: "must be null for wakeup jobs",
        });
      }
      if (!job.recurring) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["recurring"],
          message: "must be true for wakeup jobs",
        });
      }
      if (job.jitterMs !== 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["jitterMs"],
          message: "must be zero for wakeup jobs",
        });
      }
      const shouldHaveIterationStart = job.state === "awaiting_decision";
      if (shouldHaveIterationStart !== (job.iterationStartedAt !== null)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["iterationStartedAt"],
          message: shouldHaveIterationStart
            ? "must be set while awaiting a decision"
            : "must be null unless awaiting a decision",
        });
      }
    }

    if (job.state === "paused_error") {
      if (job.lastError === null || job.lastError.length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lastError"],
          message: "must contain an error for paused jobs",
        });
      }
    } else if (job.lastError !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["lastError"],
        message: "must be null unless the job is paused",
      });
    }

    if (job.nextRunAt !== job.nextScheduledAt + job.jitterMs) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["nextRunAt"],
        message: "must equal nextScheduledAt plus jitterMs",
      });
    }
  });

const taskFileSchema = z
  .object({
    version: z.literal(1),
    revision: nonNegativeSafeInteger,
    jobs: z.array(durableJobSchema),
  })
  .strict();

const leaseSchema = z
  .object({
    version: z.literal(1),
    token: z.string().regex(OWNER_TOKEN),
    processInstanceId: z.string().regex(UUID),
    pid: positiveSafeInteger,
    sessionId: nonEmptyString,
    sessionFile: canonicalAbsolutePath,
    acquiredAt: timestamp,
    expiresAt: timestamp,
  })
  .strict();

const barrierSchema = z
  .object({
    version: z.literal(1),
    sessionKey: z.string(),
    sessionId: z.string(),
    sessionFile: canonicalAbsolutePath.nullable(),
    taskId: z.string().regex(JOB_ID),
    occurrenceToken: z.string().regex(OCCURRENCE_TOKEN),
    envelopedPromptSha256: z.string().regex(SHA256),
    processInstanceId: z.string().regex(UUID),
    pid: positiveSafeInteger,
    state: z.enum(["pending", "running"]),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
  })
  .strict()
  .superRefine((barrier, context) => {
    if (barrier.state === "pending" && barrier.startedAt !== null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["startedAt"],
        message: "must be null while pending",
      });
    }
    if (barrier.state === "running" && barrier.startedAt === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["startedAt"],
        message: "must be set while running",
      });
    }
  });

function formatPath(path: (string | number)[]): string {
  if (path.length === 0) {
    return "value";
  }
  return path.reduce<string>((result, segment) => {
    if (typeof segment === "number") {
      return `${result}[${segment}]`;
    }
    return result.length === 0 ? segment : `${result}.${segment}`;
  }, "");
}

function parseStrict<T>(schema: z.ZodTypeAny, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data as T;
  }

  const issue = result.error.issues[0];
  if (!issue) {
    throw new LoopValidationError("value", "validation failed");
  }
  throw new LoopValidationError(formatPath(issue.path), issue.message);
}

export function parseTaskFile(value: unknown): TaskFileV1 {
  return parseStrict<TaskFileV1>(taskFileSchema, value);
}

export function parseLease(value: unknown): LeaseV1 {
  return parseStrict<LeaseV1>(leaseSchema, value);
}

export function parseBarrier(value: unknown): DispatchBarrierV1 {
  return parseStrict<DispatchBarrierV1>(barrierSchema, value);
}
