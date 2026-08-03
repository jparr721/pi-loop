import { LoopValidationError } from "../domain/errors.js";
import { sha256Hex } from "../domain/ids.js";

const HOUR_MS = 60 * 60 * 1_000;
const RECURRING_MAX_MS = 30 * 60 * 1_000;
const ONE_SHOT_MAX_MS = 90 * 1_000;

function assertMilliseconds(value: number, field: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new LoopValidationError(field, "must be integer milliseconds");
  }
}

function offsetFor(jobId: string, capMs: number): number {
  const firstWordHex = sha256Hex(jobId).slice(0, 16);
  const firstWord = BigInt(`0x${firstWordHex}`);
  return Number(firstWord % BigInt(capMs + 1));
}

export function jitterFor(
  jobId: string,
  recurring: boolean,
  baseMs: number,
  followingMs: number,
): number {
  assertMilliseconds(baseMs, "baseMs");
  assertMilliseconds(followingMs, "followingMs");

  if (recurring) {
    const intervalMs = followingMs - baseMs;
    if (intervalMs <= 0) {
      throw new LoopValidationError("followingMs", "must be later than baseMs for a recurring job");
    }
    const capMs =
      intervalMs < HOUR_MS
        ? Math.min(RECURRING_MAX_MS, Math.floor(intervalMs / 2))
        : RECURRING_MAX_MS;
    return offsetFor(jobId, capMs);
  }

  const minute = new Date(baseMs).getMinutes();
  if (minute !== 0 && minute !== 30) {
    return 0;
  }
  const offset = offsetFor(jobId, ONE_SHOT_MAX_MS);
  return offset === 0 ? 0 : -offset;
}
