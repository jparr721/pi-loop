import type { SchedulerJob } from "../domain/types.js";
import { RepositoryCorruptionError, type TaskRepository, type TaskView } from "./contracts.js";

function compareJobs(left: TaskView, right: TaskView): number {
  return (
    left.nextRunAt - right.nextRunAt ||
    left.createdAt - right.createdAt ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

function asView(job: SchedulerJob, durable: boolean): TaskView {
  return structuredClone({ ...job, durable });
}

export class CompositeTaskRepository {
  readonly #memory: TaskRepository;
  readonly #durable: TaskRepository;

  constructor(memory: TaskRepository, durable: TaskRepository) {
    this.#memory = memory;
    this.#durable = durable;
  }

  async list(): Promise<TaskView[]> {
    const [memoryJobs, durableJobs] = await Promise.all([
      this.#memory.list(),
      this.#durable.list(),
    ]);
    const jobs = [
      ...memoryJobs.map((job) => asView(job, false)),
      ...durableJobs.map((job) => asView(job, true)),
    ];
    const seen = new Set<string>();
    for (const { id } of jobs) {
      if (seen.has(id)) {
        throw new RepositoryCorruptionError(id);
      }
      seen.add(id);
    }

    return jobs.sort(compareJobs);
  }

  async get(id: string): Promise<TaskView | undefined> {
    const [memoryJob, durableJob] = await Promise.all([
      this.#memory.get(id),
      this.#durable.get(id),
    ]);
    if (memoryJob !== undefined && durableJob !== undefined) {
      throw new RepositoryCorruptionError(id);
    }
    if (memoryJob !== undefined) {
      return asView(memoryJob, false);
    }
    return durableJob === undefined ? undefined : asView(durableJob, true);
  }

  async delete(id: string): Promise<boolean> {
    const [memoryJob, durableJob] = await Promise.all([
      this.#memory.get(id),
      this.#durable.get(id),
    ]);
    if (memoryJob !== undefined && durableJob !== undefined) {
      throw new RepositoryCorruptionError(id);
    }
    if (memoryJob !== undefined) {
      return this.#memory.delete(id);
    }
    return durableJob === undefined ? false : this.#durable.delete(id);
  }
}
