import { describe, expect, it } from "vitest";
import { parseLoopDuration } from "../../src/cron/duration.js";
import { jitterFor } from "../../src/cron/jitter.js";
import { humanizeCron, nextOccurrence, nextTwoOccurrences } from "../../src/cron/schedule.js";
import { validateCron } from "../../src/cron/validate.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

describe("cron validation", () => {
  it("normalizes ASCII whitespace and accepts the supported five-field grammar", () => {
    const expressions = [
      "* * * * *",
      "5 4 3 2 1",
      "1-20/3 0-23/2 1-31 1-12 0-7",
      "0,15,30,45 8,17 * * 1-5",
      "*/15 */2 */3 */4 */2",
    ];

    for (const expression of expressions) {
      expect(validateCron(expression).expression).toBe(expression);
    }
    expect(validateCron("\t*/5  \n*\r *\f*\v* ").expression).toBe("*/5 * * * *");
  });

  it("requires exactly five fields", () => {
    expect(() => validateCron("0 0 * *")).toThrow(/exactly five fields/i);
    expect(() => validateCron("0 0 0 * * *")).toThrow(/exactly five fields/i);
  });

  it("rejects out-of-bounds values, invalid ranges, lists, and steps", () => {
    const invalid = [
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 0 *",
      "* * * 13 *",
      "* * * * 8",
      "* * * * */8",
      "10-5 * * * *",
      "*/0 * * * *",
      "*/61 * * * *",
      "1,,2 * * * *",
      "1/2/3 * * * *",
    ];

    for (const expression of invalid) {
      expect(() => validateCron(expression), expression).toThrow();
    }
  });

  it("accepts both Sunday values", () => {
    expect(validateCron("0 0 * * 0").expression).toBe("0 0 * * 0");
    expect(validateCron("0 0 * * 7").expression).toBe("0 0 * * 7");
  });

  it("rejects names and package extensions before occurrence parsing", () => {
    expect(() => validateCron("0 0 1 JAN *")).toThrow(/month names/i);
    expect(() => validateCron("0 0 * * MON")).toThrow(/day-of-week names/i);
    for (const operator of ["L", "W", "?", "#", "H"]) {
      expect(() => validateCron(`0 0 ${operator} * *`), operator).toThrow(/unsupported|invalid/i);
    }
  });

  it("rejects schedules with no occurrence in the following calendar year", () => {
    expect(() => validateCron("0 0 31 2 *")).toThrow(/no occurrence/i);
  });
});

describe("cron occurrences", () => {
  it("uses Vixie OR semantics when both day fields are constrained", () => {
    const cron = validateCron("0 9 13 * 1");
    const [monday, thirteenth] = nextTwoOccurrences(
      cron,
      Date.parse("2025-01-05T00:00:00.000Z"),
      "UTC",
    );

    expect(new Date(monday).toISOString()).toBe("2025-01-06T09:00:00.000Z");
    expect(new Date(thirteenth).toISOString()).toBe("2025-01-13T09:00:00.000Z");
  });

  it("calculates through the spring DST jump in an injected timezone", () => {
    const cron = validateCron("0 * * * *");
    const next = nextOccurrence(cron, Date.parse("2025-03-09T06:30:00.000Z"), "America/New_York");

    expect(new Date(next).toISOString()).toBe("2025-03-09T07:00:00.000Z");
  });

  it("calculates through the fall DST repeat in an injected timezone", () => {
    const cron = validateCron("0 * * * *");
    const occurrences = nextTwoOccurrences(
      cron,
      Date.parse("2025-11-02T04:30:00.000Z"),
      "America/New_York",
    );

    expect(occurrences.map((value) => new Date(value).toISOString())).toEqual([
      "2025-11-02T05:00:00.000Z",
      "2025-11-02T06:00:00.000Z",
    ]);
  });

  it("rejects non-integer millisecond inputs", () => {
    const cron = validateCron("* * * * *");
    expect(() => nextOccurrence(cron, 1.5, "UTC")).toThrow(/integer milliseconds/i);
  });
});

describe("cron humanization", () => {
  it("humanizes common cadence forms and preserves a useful complex fallback", () => {
    expect(humanizeCron(validateCron("* * * * *"))).toBe("every minute");
    expect(humanizeCron(validateCron("*/5 * * * *"))).toBe("every 5 minutes");
    expect(humanizeCron(validateCron("0 */2 * * *"))).toBe("every 2 hours");
    expect(humanizeCron(validateCron("0 0 */3 * *"))).toBe("every 3 calendar days");
    expect(humanizeCron(validateCron("15 9 * * 1-5"))).toBe("cron: 15 9 * * 1-5");
  });
});

describe("compatibility jitter", () => {
  it("uses the first unsigned SHA-256 word and an inclusive recurring cap", () => {
    const base = Date.parse("2025-01-01T00:00:00.000Z");

    expect(jitterFor("00000000", true, base, base + 10 * MINUTE_MS)).toBe(127_853);
    expect(jitterFor("00000000", true, base, base + HOUR_MS)).toBe(1_343_243);
    expect(jitterFor("00000000", true, base, base + 8 * HOUR_MS)).toBe(1_343_243);
  });

  it("uses negative offsets through 90 seconds only for eligible one-shots", () => {
    const onHour = Date.parse("2025-01-01T10:00:00.000Z");
    const onHalfHour = Date.parse("2025-01-01T10:30:00.000Z");
    const otherMinute = Date.parse("2025-01-01T10:29:00.000Z");

    expect(jitterFor("00000000", false, onHour, onHour)).toBe(-13_993);
    expect(jitterFor("00000000", false, onHalfHour, onHalfHour)).toBe(-13_993);
    expect(jitterFor("00000000", false, otherMinute, otherMinute)).toBe(0);
  });
});

describe("loop duration normalization", () => {
  const minuteSteps = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
  const hourSteps = [1, 2, 3, 4, 6, 8, 12];
  const daySteps = [1, 2, 3, 4, 5, 6, 7];

  it("maps every allowed minute cadence", () => {
    for (const step of minuteSteps) {
      expect(parseLoopDuration(`${step}m`)).toEqual({
        cron: `*/${step} * * * *`,
        nominalMs: step * MINUTE_MS,
        label: step === 1 ? "every minute" : `every ${step} minutes`,
      });
    }
  });

  it("maps every allowed hour cadence", () => {
    for (const step of hourSteps) {
      expect(parseLoopDuration(`${step}h`)).toEqual({
        cron: `0 */${step} * * *`,
        nominalMs: step * HOUR_MS,
        label: step === 1 ? "every hour" : `every ${step} hours`,
      });
    }
  });

  it("maps every allowed calendar-day cadence", () => {
    for (const step of daySteps) {
      expect(parseLoopDuration(`${step}d`)).toEqual({
        cron: `0 0 */${step} * *`,
        nominalMs: step * DAY_MS,
        label: step === 1 ? "every calendar day" : `every ${step} calendar days`,
      });
    }
  });

  it("ceilings seconds before selecting the nearest cadence", () => {
    expect(parseLoopDuration("90s")).toEqual({
      cron: "*/2 * * * *",
      nominalMs: 2 * MINUTE_MS,
      label: "every 2 minutes",
    });
    expect(parseLoopDuration("60s").cron).toBe("*/1 * * * *");
    expect(parseLoopDuration("61s").cron).toBe("*/2 * * * *");
  });

  it("selects the nearest cadence and chooses the slower cadence on a tie", () => {
    expect(parseLoopDuration("8m").cron).toBe("*/10 * * * *");
    expect(parseLoopDuration("90m")).toMatchObject({
      cron: "0 */2 * * *",
      nominalMs: 2 * HOUR_MS,
    });
  });

  it("rejects malformed, non-positive, unsafe, and over-seven-day durations", () => {
    for (const input of ["", "0m", "1.5h", "-1h", "8d", "1w", " 5m", "5m "]) {
      expect(() => parseLoopDuration(input), input).toThrow();
    }
  });
});
