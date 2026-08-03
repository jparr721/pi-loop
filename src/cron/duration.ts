import { LoopValidationError } from "../domain/errors.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_DURATION_MS = 7 * DAY_MS;

interface Cadence {
  cron: string;
  nominalMs: number;
  label: string;
}

function pluralLabel(value: number, singular: string, plural = `${singular}s`): string {
  return value === 1 ? `every ${singular}` : `every ${value} ${plural}`;
}

const MINUTE_STEPS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30] as const;
const HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;
const DAY_STEPS = [1, 2, 3, 4, 5, 6, 7] as const;

const CADENCES: readonly Cadence[] = [
  ...MINUTE_STEPS.map((step) => ({
    cron: `*/${step} * * * *`,
    nominalMs: step * MINUTE_MS,
    label: pluralLabel(step, "minute"),
  })),
  ...HOUR_STEPS.map((step) => ({
    cron: `0 */${step} * * *`,
    nominalMs: step * HOUR_MS,
    label: pluralLabel(step, "hour"),
  })),
  ...DAY_STEPS.map((step) => ({
    cron: `0 0 */${step} * *`,
    nominalMs: step * DAY_MS,
    label: pluralLabel(step, "calendar day", "calendar days"),
  })),
];

function targetMilliseconds(amount: bigint, unit: string): bigint {
  switch (unit) {
    case "s":
      return ((amount + 59n) / 60n) * BigInt(MINUTE_MS);
    case "m":
      return amount * BigInt(MINUTE_MS);
    case "h":
      return amount * BigInt(HOUR_MS);
    case "d":
      return amount * BigInt(DAY_MS);
    default:
      throw new LoopValidationError("duration", "unit must be s, m, h, or d");
  }
}

export function parseLoopDuration(input: string): {
  cron: string;
  nominalMs: number;
  label: string;
} {
  const match = /^(\d+)([smhd])$/.exec(input);
  if (!match) {
    throw new LoopValidationError(
      "duration",
      "must be a positive whole number followed by s, m, h, or d",
    );
  }

  const amount = BigInt(match[1] ?? "0");
  if (amount <= 0n) {
    throw new LoopValidationError("duration", "must be positive");
  }

  const unit = match[2] ?? "";
  const rawUnitMs =
    unit === "s" ? 1_000n : unit === "m" ? 60_000n : unit === "h" ? 3_600_000n : 86_400_000n;
  if (amount * rawUnitMs > BigInt(MAX_DURATION_MS)) {
    throw new LoopValidationError("duration", "must not exceed seven days");
  }

  const targetMs = Number(targetMilliseconds(amount, unit));
  let selected = CADENCES[0] as Cadence;
  let selectedDistance = Math.abs(selected.nominalMs - targetMs);
  for (const candidate of CADENCES.slice(1)) {
    const distance = Math.abs(candidate.nominalMs - targetMs);
    if (
      distance < selectedDistance ||
      (distance === selectedDistance && candidate.nominalMs > selected.nominalMs)
    ) {
      selected = candidate;
      selectedDistance = distance;
    }
  }

  return { ...selected };
}
