import { humanizeCron } from "../cron/schedule.js";
import type { SchedulerJob } from "../domain/types.js";
import type { SchedulerStatus } from "../scheduler/engine.js";

const PROMPT_PREVIEW_BYTES = 96;
const ERROR_PREVIEW_BYTES = 240;

export interface CronCreateDetails {
  readonly id: string;
  readonly cron: string;
  readonly humanSchedule: string;
  readonly recurring: boolean;
  readonly durable: boolean;
  readonly nextScheduledAt: string;
  readonly nextRunAt: string;
  readonly jitterMs: number;
  readonly expiresAt: string;
}

export interface ListedJobDetails {
  readonly id: string;
  readonly kind: SchedulerJob["kind"];
  readonly promptMode: SchedulerJob["promptMode"];
  readonly prompt: string;
  readonly cron: string | null;
  readonly humanSchedule: string;
  readonly recurring: boolean;
  readonly durable: boolean;
  readonly state: SchedulerJob["state"] | "queued" | "running";
  readonly nextScheduledAt: string;
  readonly nextRunAt: string;
  readonly expiresAt: string;
  readonly runCount: number;
  readonly wakeupReason: string | null;
  readonly lastError: string | null;
}

export interface CronListDetails {
  readonly jobs: ListedJobDetails[];
}

export interface CronDeleteDetails {
  readonly id: string;
  readonly deleted: boolean;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "…";
  const available = maxBytes - Buffer.byteLength(suffix, "utf8");
  let used = 0;
  let result = "";
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size > available) break;
    used += size;
    result += character;
  }
  return `${result}${suffix}`;
}

function iso(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function scheduleFor(job: SchedulerJob): string {
  if (job.kind === "wakeup") return "self-paced wakeup";
  return humanizeCron({ expression: job.cron ?? "" });
}

function compareJobs(left: SchedulerJob, right: SchedulerJob): number {
  return (
    left.nextRunAt - right.nextRunAt ||
    left.createdAt - right.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function displayState(job: SchedulerJob, scheduler: SchedulerStatus): ListedJobDetails["state"] {
  if (scheduler.activeTaskId !== job.id) return job.state;
  return scheduler.state === "running" ? "running" : "queued";
}

export function cronCreateDetails(job: SchedulerJob): CronCreateDetails {
  if (job.cron === null) throw new Error("CronCreate result requires a cron job");
  return {
    id: job.id,
    cron: job.cron,
    humanSchedule: scheduleFor(job),
    recurring: job.recurring,
    durable: job.durable,
    nextScheduledAt: iso(job.nextScheduledAt),
    nextRunAt: iso(job.nextRunAt),
    jitterMs: job.jitterMs,
    expiresAt: iso(job.expiresAt),
  };
}

export function listedJobDetails(job: SchedulerJob, scheduler: SchedulerStatus): ListedJobDetails {
  return {
    id: job.id,
    kind: job.kind,
    promptMode: job.promptMode,
    prompt:
      job.promptMode === "maintenance"
        ? "[maintenance prompt resolved at dispatch]"
        : truncateUtf8(job.prompt, PROMPT_PREVIEW_BYTES),
    cron: job.cron,
    humanSchedule: scheduleFor(job),
    recurring: job.recurring,
    durable: job.durable,
    state: displayState(job, scheduler),
    nextScheduledAt: iso(job.nextScheduledAt),
    nextRunAt: iso(job.nextRunAt),
    expiresAt: iso(job.expiresAt),
    runCount: job.runCount,
    wakeupReason: job.wakeupReason,
    lastError: job.lastError === null ? null : truncateUtf8(job.lastError, ERROR_PREVIEW_BYTES),
  };
}

export function cronListDetails(
  jobs: readonly SchedulerJob[],
  scheduler: SchedulerStatus,
): CronListDetails {
  return {
    jobs: [...jobs].sort(compareJobs).map((job) => listedJobDetails(job, scheduler)),
  };
}

export function renderCronCreate(details: CronCreateDetails): string {
  return `Created ${details.id} · ${details.humanSchedule} · ${details.durable ? "durable" : "session-only"} · next ${details.nextRunAt}`;
}

export function renderCronList(details: CronListDetails): string {
  if (details.jobs.length === 0) return "No active pi-loop jobs.";
  return details.jobs
    .map(
      (job) =>
        `${job.id} · ${job.humanSchedule} · ${job.state} · ${job.durable ? "durable" : "session-only"} · next ${job.nextRunAt} · ${job.prompt}${job.wakeupReason === null ? "" : ` · reason ${job.wakeupReason}`}`,
    )
    .join("\n");
}

export function renderCronListCompact(details: CronListDetails): string {
  if (details.jobs.length === 0) return "No active pi-loop jobs.";
  return details.jobs
    .map(
      (job) =>
        `${job.id} · ${job.humanSchedule} · ${job.state} · ${job.durable ? "durable" : "session-only"} · next ${job.nextRunAt} · prompt [redacted]${job.wakeupReason === null ? "" : ` · reason ${job.wakeupReason}`}`,
    )
    .join("\n");
}

export function renderCronDelete(details: CronDeleteDetails): string {
  return details.deleted ? `Deleted pi-loop job ${details.id}.` : `No pi-loop job ${details.id}.`;
}

export function renderToolCall(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "CronCreate":
      return `CronCreate ${typeof args.cron === "string" ? args.cron : ""} · prompt [redacted]`;
    case "CronDelete":
      return `CronDelete ${typeof args.id === "string" ? args.id : ""}`;
    case "ScheduleWakeup":
      return args.stop === true
        ? "ScheduleWakeup stop"
        : `ScheduleWakeup ${String(args.delaySeconds ?? "?")}s${args.prompt === undefined ? "" : " · replacement [redacted]"}`;
    default:
      return name;
  }
}

export function statusText(jobs: readonly SchedulerJob[], scheduler: SchedulerStatus): string {
  if (jobs.length === 0 && scheduler.state === "idle" && scheduler.lastError === null) {
    return "pi-loop · 0 active · idle";
  }
  const nearest = [...jobs].sort(compareJobs)[0];
  const next = nearest === undefined ? "none" : iso(nearest.nextRunAt);
  const problem = scheduler.unconfirmedDispatch
    ? " · unconfirmed dispatch quarantined"
    : scheduler.lastError === null
      ? ""
      : ` · error: ${truncateUtf8(scheduler.lastError, ERROR_PREVIEW_BYTES)}`;
  return `pi-loop · ${jobs.length} active · ${scheduler.state} · next ${next}${problem}`;
}

export class CompactTextComponent {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  render(width: number): string[] {
    return this.#text
      .split("\n")
      .map((line) => (line.length <= width ? line : line.slice(0, width)));
  }

  invalidate(): void {
    // Immutable component.
  }
}
