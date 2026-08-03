export interface CancelableSchedulerTimer {
  cancel(): void;
}

export interface SchedulerClock {
  now(): number;
  setTimer(delayMs: number, callback: () => void): CancelableSchedulerTimer;
}

export const systemSchedulerClock: SchedulerClock = {
  now: Date.now,
  setTimer(delayMs, callback) {
    const handle = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(handle) };
  },
};
