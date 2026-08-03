import { isDeepStrictEqual } from "node:util";
import type { SchedulerJob } from "../domain/types.js";
import {
  type AdvanceJob,
  type ClaimResult,
  MAX_JOBS_PER_REPOSITORY,
  RepositoryConflictError,
  RepositoryLimitError,
  type TaskRepository,
} from "./contracts.js";

type StoredSchedulerJob = Omit<SchedulerJob, "durable">;

function compareJobs(left: SchedulerJob, right: SchedulerJob): number {
  return (
    left.nextRunAt - right.nextRunAt ||
    left.createdAt - right.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function toStored(job: SchedulerJob): StoredSchedulerJob {
  const { durable: _durable, ...stored } = structuredClone(job);
  return stored;
}

function toView(job: StoredSchedulerJob): SchedulerJob {
  return structuredClone({ ...job, durable: false });
}

export class MemoryTaskRepository implements TaskRepository {
  readonly #advance: AdvanceJob;
  readonly #jobs = new Map<string, StoredSchedulerJob>();
  #mutations: Promise<void> = Promise.resolve();

  constructor(advance: AdvanceJob) {
    this.#advance = advance;
  }

  async list(): Promise<SchedulerJob[]> {
    await this.#mutations;
    return [...this.#jobs.values()].map(toView).sort(compareJobs);
  }

  async get(id: string): Promise<SchedulerJob | undefined> {
    await this.#mutations;
    const found = this.#jobs.get(id);
    return found === undefined ? undefined : toView(found);
  }

  create(job: SchedulerJob): Promise<void> {
    return this.#mutate(() => {
      if (this.#jobs.has(job.id)) {
        throw new RepositoryConflictError(job.id);
      }
      if (this.#jobs.size >= MAX_JOBS_PER_REPOSITORY) {
        throw new RepositoryLimitError();
      }
      this.#jobs.set(job.id, toStored(job));
    });
  }

  update(
    id: string,
    mutate: (job: SchedulerJob) => SchedulerJob | null,
  ): Promise<SchedulerJob | undefined> {
    return this.#mutate(() => {
      const found = this.#jobs.get(id);
      if (found === undefined) {
        return undefined;
      }

      const updated = mutate(toView(found));
      if (updated === null) {
        this.#jobs.delete(id);
        return undefined;
      }
      this.#assertSameId(id, updated);
      const stored = toStored(updated);
      this.#jobs.set(id, stored);
      return toView(stored);
    });
  }

  delete(id: string): Promise<boolean> {
    return this.#mutate(() => this.#jobs.delete(id));
  }

  claimDue(claimTime: number, id: string, expectedJob: SchedulerJob): Promise<ClaimResult> {
    const expectedSnapshot = structuredClone(expectedJob);
    return this.#mutate(() => {
      const found = this.#jobs.get(id);
      if (
        found === undefined ||
        !isDeepStrictEqual(toView(found), expectedSnapshot) ||
        found.state !== "scheduled" ||
        (found.nextRunAt > claimTime &&
          !(found.kind === "cron" && found.recurring && found.expiresAt <= claimTime))
      ) {
        return undefined;
      }

      const result = this.#advance(toView(found), claimTime);
      this.#assertSameId(id, result.claimedJob);
      if (result.persistedJob === null) {
        this.#jobs.delete(id);
      } else {
        this.#assertSameId(id, result.persistedJob);
        this.#jobs.set(id, toStored(result.persistedJob));
      }
      return structuredClone(result);
    });
  }

  #assertSameId(id: string, job: SchedulerJob): void {
    if (job.id !== id) {
      throw new RepositoryConflictError(job.id);
    }
  }

  #mutate<T>(operation: () => T): Promise<T> {
    const result = this.#mutations.then(operation);
    this.#mutations = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
