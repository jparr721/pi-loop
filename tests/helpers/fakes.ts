import type { CancelableSchedulerTimer, SchedulerClock } from "../../src/scheduler/clock.js";
import type { DispatchPort } from "../../src/scheduler/engine.js";

interface ScheduledTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
}

export class FakeClock implements SchedulerClock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, ScheduledTimer>();

  constructor(now = 0) {
    this.#now = now;
  }

  now(): number {
    return this.#now;
  }

  setTimer(delayMs: number, callback: () => void): CancelableSchedulerTimer {
    const timer: ScheduledTimer = {
      id: this.#nextId,
      dueAt: this.#now + delayMs,
      callback,
      cancelled: false,
    };
    this.#nextId += 1;
    this.#timers.set(timer.id, timer);
    return {
      cancel: () => {
        timer.cancelled = true;
        this.#timers.delete(timer.id);
      },
    };
  }

  get pendingTimers(): readonly { id: number; dueAt: number }[] {
    return [...this.#timers.values()]
      .filter((timer) => !timer.cancelled)
      .sort((left, right) => left.dueAt - right.dueAt || left.id - right.id)
      .map(({ id, dueAt }) => ({ id, dueAt }));
  }

  setNow(now: number): void {
    this.#now = now;
  }

  fireNext(options: { advance?: boolean } = {}): boolean {
    const timer = [...this.#timers.values()]
      .filter((candidate) => !candidate.cancelled)
      .sort((left, right) => left.dueAt - right.dueAt || left.id - right.id)[0];
    if (timer === undefined) return false;
    this.#timers.delete(timer.id);
    if (options.advance !== false) this.#now = timer.dueAt;
    timer.callback();
    return true;
  }

  advanceBy(milliseconds: number): void {
    const target = this.#now + milliseconds;
    for (;;) {
      const timer = [...this.#timers.values()]
        .filter((candidate) => !candidate.cancelled && candidate.dueAt <= target)
        .sort((left, right) => left.dueAt - right.dueAt || left.id - right.id)[0];
      if (timer === undefined) break;
      this.#timers.delete(timer.id);
      this.#now = timer.dueAt;
      timer.callback();
    }
    this.#now = target;
  }
}

export class FakeDispatch implements DispatchPort {
  readonly sent: string[] = [];
  onSend: ((envelopedPrompt: string) => void) | undefined;

  send(envelopedPrompt: string): void {
    this.sent.push(envelopedPrompt);
    this.onSend?.(envelopedPrompt);
  }
}
