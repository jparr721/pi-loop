import { CronExpressionParser } from "cron-parser";
import { LoopValidationError } from "../domain/errors.js";

export interface ValidatedCron {
  readonly expression: string;
}

interface FieldDefinition {
  name: string;
  min: number;
  max: number;
  stepMax?: number;
  namesMessage?: string;
}

const FIELDS: readonly FieldDefinition[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, namesMessage: "month names are not supported" },
  {
    name: "day of week",
    min: 0,
    max: 7,
    stepMax: 7,
    namesMessage: "day-of-week names are not supported",
  },
];

const ASCII_WHITESPACE = /[ \t\r\n\f\v]+/;
const TRIM_ASCII_WHITESPACE = /^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g;
const UNSIGNED_INTEGER = /^\d+$/;

function fail(fieldPath: string, detail: string): never {
  throw new LoopValidationError(fieldPath, detail);
}

function parseInteger(value: string, field: FieldDefinition, kind: "value" | "step"): number {
  if (!UNSIGNED_INTEGER.test(value)) {
    if (/[A-Za-z]/.test(value) && field.namesMessage) {
      fail("cron", field.namesMessage);
    }
    fail(`cron.${field.name}`, `invalid or unsupported ${kind} ${JSON.stringify(value)}`);
  }

  const parsed = Number(value);
  const minimum = kind === "step" ? 1 : field.min;
  const maximum = kind === "step" ? (field.stepMax ?? field.max - field.min + 1) : field.max;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    fail(`cron.${field.name}`, `${kind} must be between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function validateBase(base: string, field: FieldDefinition): void {
  if (base === "*") {
    return;
  }

  const range = base.split("-");
  if (range.length === 1) {
    parseInteger(base, field, "value");
    return;
  }
  if (range.length !== 2) {
    fail(`cron.${field.name}`, `invalid or unsupported range ${JSON.stringify(base)}`);
  }

  const start = parseInteger(range[0] ?? "", field, "value");
  const end = parseInteger(range[1] ?? "", field, "value");
  if (start > end) {
    fail(`cron.${field.name}`, "range start must not exceed range end");
  }
}

function validatePart(part: string, field: FieldDefinition): void {
  if (part.length === 0) {
    fail(`cron.${field.name}`, "list entries must not be empty");
  }

  const stepParts = part.split("/");
  if (stepParts.length > 2) {
    fail(`cron.${field.name}`, `invalid or unsupported step ${JSON.stringify(part)}`);
  }

  const base = stepParts[0] ?? "";
  validateBase(base, field);
  if (stepParts.length === 2) {
    parseInteger(stepParts[1] ?? "", field, "step");
  }
}

function validateField(value: string, field: FieldDefinition): void {
  if (/[A-Za-z]/.test(value) && field.namesMessage) {
    fail("cron", field.namesMessage);
  }
  for (const part of value.split(",")) {
    validatePart(part, field);
  }
}

function endOfFollowingCalendarYear(from: Date): Date {
  const end = new Date(from.getTime());
  end.setFullYear(end.getFullYear() + 1);
  return end;
}

export function validateCron(expression: string): ValidatedCron {
  if (typeof expression !== "string") {
    fail("cron", "must be a string");
  }

  const trimmed = expression.replace(TRIM_ASCII_WHITESPACE, "");
  const fields = trimmed.length === 0 ? [] : trimmed.split(ASCII_WHITESPACE);
  if (fields.length !== FIELDS.length) {
    fail("cron", "must contain exactly five fields");
  }

  for (let index = 0; index < FIELDS.length; index += 1) {
    validateField(fields[index] ?? "", FIELDS[index] as FieldDefinition);
  }

  const normalized = fields.join(" ");
  const now = new Date();
  try {
    const parsed = CronExpressionParser.parse(normalized, {
      currentDate: now,
      endDate: endOfFollowingCalendarYear(now),
    });
    if (!parsed.hasNext()) {
      fail("cron", "has no occurrence in the following calendar year");
    }
  } catch (error) {
    if (error instanceof LoopValidationError) {
      throw error;
    }
    fail(
      "cron",
      `has no occurrence in the following calendar year (${error instanceof Error ? error.message : "invalid expression"})`,
    );
  }

  return Object.freeze({ expression: normalized });
}
