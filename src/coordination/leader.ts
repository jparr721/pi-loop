import type { DispatchBarrierV1, LeaseV1 } from "../domain/types.js";
import {
  type BarrierInput,
  LEASE_RENEWAL_MS,
  type ProcessIdentity,
  type SessionStateStore,
} from "./state-store.js";

export interface LeaderActivity {
  readonly dueWork: boolean;
  readonly queuedWork: boolean;
  readonly running: boolean;
  readonly barrierActive: boolean;
}

export interface OnDemandLeaderOptions {
  readonly store: SessionStateStore;
  readonly owner: ProcessIdentity;
  readonly now?: () => number;
}

export type LeaderBarrierInput = Omit<BarrierInput, "leaseToken" | "owner">;

export interface PreparedClaim<T> {
  readonly barrier: DispatchBarrierV1;
  readonly result: T;
}

function hasActivity(activity: LeaderActivity): boolean {
  return activity.dueWork || activity.queuedWork || activity.running || activity.barrierActive;
}

function validNow(now: number): boolean {
  return Number.isSafeInteger(now) && now >= 0;
}

export class OnDemandLeader {
  readonly #store: SessionStateStore;
  readonly #owner: ProcessIdentity;
  readonly #now: () => number;
  #lease: LeaseV1 | undefined;
  #ephemeralLeader = false;
  #renewAt: number | undefined;

  constructor(options: OnDemandLeaderOptions) {
    this.#store = options.store;
    this.#owner = options.owner;
    this.#now = options.now ?? Date.now;
  }

  get isLeader(): boolean {
    return this.#store.persisted ? this.#lease !== undefined : this.#ephemeralLeader;
  }

  get leaseToken(): string | undefined {
    return this.#lease?.token;
  }

  get currentLease(): LeaseV1 | undefined {
    return this.#lease === undefined ? undefined : structuredClone(this.#lease);
  }

  async update(activity: LeaderActivity, observedAt: number = this.#now()): Promise<boolean> {
    if (!validNow(observedAt)) throw new RangeError("leader clock must return a safe timestamp");
    if (!hasActivity(activity)) {
      await this.release();
      return false;
    }

    if (!this.#store.persisted) {
      this.#ephemeralLeader = true;
      return true;
    }

    if (this.#lease !== undefined && this.#renewAt !== undefined && observedAt < this.#renewAt) {
      return true;
    }

    const lease = await this.#store.acquireOrRenewLease(this.#owner, observedAt);
    if (lease === undefined) {
      this.#lease = undefined;
      this.#renewAt = undefined;
      return false;
    }
    const renewAt = observedAt + LEASE_RENEWAL_MS;
    if (!Number.isSafeInteger(renewAt))
      throw new RangeError("lease renewal exceeds safe time range");
    this.#lease = lease;
    this.#renewAt = renewAt;
    return true;
  }

  async createBarrierBeforeClaim<T>(
    input: LeaderBarrierInput,
    claim: () => Promise<T | undefined>,
  ): Promise<PreparedClaim<T> | undefined> {
    if (!this.isLeader) return undefined;
    const barrier = await this.#store.createBarrier({
      ...input,
      owner: this.#owner,
      ...(this.#lease === undefined ? {} : { leaseToken: this.#lease.token }),
    });
    try {
      const result = await claim();
      if (result === undefined) {
        await this.#store.clearBarrier(barrier.occurrenceToken, {
          kind: "claim-failed",
          owner: this.#owner,
        });
        return undefined;
      }
      return { barrier, result };
    } catch (error) {
      await this.#store.clearBarrier(barrier.occurrenceToken, {
        kind: "claim-failed",
        owner: this.#owner,
      });
      throw error;
    }
  }

  async markBarrierRunning(
    occurrenceToken: string,
    envelopedPrompt: string,
    startedAt: number = this.#now(),
  ): Promise<boolean> {
    if (!this.isLeader) return false;
    await this.#store.markRunning({
      ...(this.#lease === undefined ? {} : { leaseToken: this.#lease.token }),
      owner: this.#owner,
      occurrenceToken,
      envelopedPrompt,
      startedAt,
    });
    return true;
  }

  async clearSettledBarrier(occurrenceToken: string, envelopedPrompt: string): Promise<void> {
    await this.#store.clearBarrier(occurrenceToken, {
      kind: "settled-event",
      owner: this.#owner,
      envelopedPrompt,
    });
  }

  async clearUndispatchedBarrier(occurrenceToken: string): Promise<void> {
    await this.#store.clearBarrier(occurrenceToken, {
      kind: "dispatch-abandoned",
      owner: this.#owner,
    });
  }

  async release(): Promise<void> {
    const token = this.#lease?.token;
    if (token !== undefined) await this.#store.releaseLease(token);
    this.#lease = undefined;
    this.#renewAt = undefined;
    this.#ephemeralLeader = false;
  }
}
