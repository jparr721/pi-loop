import type { SchedulerJob } from "../domain/types.js";

export const MAX_JOBS_PER_REPOSITORY = 50;

export type TaskView = SchedulerJob & { durable: boolean };

export interface AdvanceResult {
  claimedJob: SchedulerJob;
  persistedJob: SchedulerJob | null;
  dispatchPromptMode: SchedulerJob["promptMode"];
}

export type ClaimResult = AdvanceResult | undefined;

export type AdvanceJob = (job: SchedulerJob, claimTime: number) => AdvanceResult;

export interface TaskRepository {
  list(): Promise<SchedulerJob[]>;
  get(id: string): Promise<SchedulerJob | undefined>;
  create(job: SchedulerJob): Promise<void>;
  update(
    id: string,
    mutate: (job: SchedulerJob) => SchedulerJob | null,
  ): Promise<SchedulerJob | undefined>;
  delete(id: string): Promise<boolean>;
  claimDue(now: number, id: string, expectedJob: SchedulerJob): Promise<ClaimResult>;
}

export class RepositoryConflictError extends Error {
  readonly jobId: string;

  constructor(jobId: string) {
    super(`job ID ${jobId} already exists`);
    this.name = "RepositoryConflictError";
    this.jobId = jobId;
  }
}

export class RepositoryCorruptionError extends Error {
  readonly jobId: string;

  constructor(jobId: string) {
    super(`job ID ${jobId} exists in multiple repositories`);
    this.name = "RepositoryCorruptionError";
    this.jobId = jobId;
  }
}

export class RepositoryLimitError extends Error {
  readonly limit: number;

  constructor(limit: number = MAX_JOBS_PER_REPOSITORY) {
    super(`repository job limit of ${limit} reached`);
    this.name = "RepositoryLimitError";
    this.limit = limit;
  }
}
