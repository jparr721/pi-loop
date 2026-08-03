import { CronExpressionParser, type CronExpressionOptions } from "cron-parser";
import { LoopValidationError } from "../domain/errors.js";
import type { ValidatedCron } from "./validate.js";

function assertMilliseconds(value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new LoopValidationError("afterMs", "must be integer milliseconds");
  }
}

function parserOptions(afterMs: number, timeZone?: string): CronExpressionOptions {
  const options: CronExpressionOptions = { currentDate: afterMs };
  if (timeZone !== undefined) {
    options.tz = timeZone;
  }
  return options;
}

export function nextOccurrence(cron: ValidatedCron, afterMs: number, timeZone?: string): number {
  assertMilliseconds(afterMs);
  return CronExpressionParser.parse(cron.expression, parserOptions(afterMs, timeZone))
    .next()
    .getTime();
}

export function nextTwoOccurrences(
  cron: ValidatedCron,
  afterMs: number,
  timeZone?: string,
): [number, number] {
  assertMilliseconds(afterMs);
  const parsed = CronExpressionParser.parse(cron.expression, parserOptions(afterMs, timeZone));
  return [parsed.next().getTime(), parsed.next().getTime()];
}

export function humanizeCron(cron: ValidatedCron): string {
  const [minute, hour, dayOfMonth, month, dayOfWeek] = cron.expression.split(" ");

  if (minute === "*" && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    return "every minute";
  }

  const minuteStep = /^\*\/(\d+)$/.exec(minute ?? "");
  if (minuteStep && hour === "*" && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    const step = Number(minuteStep[1]);
    return step === 1 ? "every minute" : `every ${step} minutes`;
  }

  const hourStep = /^\*\/(\d+)$/.exec(hour ?? "");
  if (minute === "0" && hourStep && dayOfMonth === "*" && month === "*" && dayOfWeek === "*") {
    const step = Number(hourStep[1]);
    return step === 1 ? "every hour" : `every ${step} hours`;
  }

  const dayStep = /^\*\/(\d+)$/.exec(dayOfMonth ?? "");
  if (minute === "0" && hour === "0" && dayStep && month === "*" && dayOfWeek === "*") {
    const step = Number(dayStep[1]);
    return step === 1 ? "every calendar day" : `every ${step} calendar days`;
  }

  return `cron: ${cron.expression}`;
}
