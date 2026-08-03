import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { matchesBarrierEnvelope } from "../coordination/state-store.js";
import type { DispatchBarrierV1, SchedulerJob } from "../domain/types.js";
import { resolveMaintenancePrompt, type MaintenanceContext } from "../loop/maintenance.js";
import type { DispatchPort } from "../scheduler/engine.js";

const ENVELOPE = /^\[pi-loop task ([0-9a-f]{8}) occurrence ([0-9a-f]{16})\]\n/;

export interface ParsedEnvelope {
  readonly taskId: string;
  readonly occurrenceToken: string;
}

export function parseDispatchEnvelope(text: string): ParsedEnvelope | undefined {
  const match = ENVELOPE.exec(text);
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined;
  return { taskId: match[1], occurrenceToken: match[2] };
}

export function matchesDispatchBarrier(barrier: DispatchBarrierV1, text: string): boolean {
  const envelope = parseDispatchEnvelope(text);
  return (
    envelope?.taskId === barrier.taskId &&
    envelope.occurrenceToken === barrier.occurrenceToken &&
    matchesBarrierEnvelope(barrier, envelope.occurrenceToken, text)
  );
}

/** Bridges fire-and-forget Pi delivery and live maintenance prompt resolution. */
export class PiDispatchPort implements DispatchPort {
  readonly #pi: Pick<ExtensionAPI, "sendUserMessage">;
  readonly #maintenance: MaintenanceContext;

  constructor(pi: Pick<ExtensionAPI, "sendUserMessage">, maintenance: MaintenanceContext) {
    this.#pi = pi;
    this.#maintenance = maintenance;
  }

  async prepare(job: SchedulerJob): Promise<SchedulerJob> {
    if (job.promptMode === "inline") return structuredClone(job);
    const prompt = await resolveMaintenancePrompt(this.#maintenance);
    return { ...structuredClone(job), prompt };
  }

  send(envelopedPrompt: string): void {
    // Pi intentionally treats this as literal user text and returns no acceptance result.
    this.#pi.sendUserMessage(envelopedPrompt);
  }
}
