export interface DurableJobV1 {
  id: string;
  sessionId: string;
  sessionFile: string;
  kind: "cron" | "wakeup";
  promptMode: "inline" | "maintenance";
  prompt: string;
  createdAt: number;
  expiresAt: number;
  nextScheduledAt: number;
  nextRunAt: number;
  lastRunAt: number | null;
  runCount: number;
  jitterMs: number;
  state: "scheduled" | "awaiting_decision" | "paused_error";
  iterationStartedAt: number | null;
  lastError: string | null;
  cron: string | null;
  recurring: boolean;
  wakeupReason: string | null;
  fallbackCount: 0 | 1;
}

export interface TaskFileV1 {
  version: 1;
  revision: number;
  jobs: DurableJobV1[];
}

export interface LeaseV1 {
  version: 1;
  token: string;
  processInstanceId: string;
  pid: number;
  sessionId: string;
  sessionFile: string;
  acquiredAt: number;
  expiresAt: number;
}

interface DispatchBarrierBaseV1 {
  version: 1;
  sessionKey: string;
  sessionId: string;
  sessionFile: string | null;
  taskId: string;
  occurrenceToken: string;
  envelopedPromptSha256: string;
  processInstanceId: string;
  pid: number;
  createdAt: number;
}

export type DispatchBarrierV1 = DispatchBarrierBaseV1 &
  (
    | {
        state: "pending";
        startedAt: null;
      }
    | {
        state: "running";
        startedAt: number;
      }
  );

export type SchedulerJob = Omit<DurableJobV1, "sessionFile"> & {
  sessionFile: string | null;
  durable: boolean;
};
