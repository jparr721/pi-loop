import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SchedulerJob, TaskFileV1 } from "../../src/domain/types.js";

export async function temporaryProject(): Promise<{
  path: string;
  cleanup(): Promise<void>;
}> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "pi-loop-")));
  return {
    path,
    cleanup: () => rm(path, { recursive: true, force: true }),
  };
}

export function durableJob(
  id: string,
  sessionFile: string,
  changes: Partial<SchedulerJob> = {},
): SchedulerJob {
  return {
    id,
    sessionId: "session-1",
    sessionFile,
    kind: "cron",
    promptMode: "inline",
    prompt: "Run the task",
    createdAt: 100,
    expiresAt: 10_000,
    nextScheduledAt: 1_000,
    nextRunAt: 1_000,
    lastRunAt: null,
    runCount: 0,
    jitterMs: 0,
    state: "scheduled",
    iterationStartedAt: null,
    lastError: null,
    cron: "* * * * *",
    recurring: true,
    wakeupReason: null,
    fallbackCount: 0,
    durable: true,
    ...changes,
  };
}

export async function readTaskFile(path: string): Promise<TaskFileV1> {
  return JSON.parse(await readFile(path, "utf8")) as TaskFileV1;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}
