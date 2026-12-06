import { describe, expect, it } from "vitest";
import {
  CronParseError,
  formatCronSummary,
  nextCronOccurrence,
  parseCronExpression,
} from "../cron";

describe("cron parser (croner)", () => {
  it("computes the next occurrence for step expressions", () => {
    const parsed = parseCronExpression("*/15 * * * *");
    const after = new Date(2026, 11, 6, 19, 14, 30);
    const next = nextCronOccurrence(parsed, after);
    expect(next.getFullYear()).toBe(2026);
    expect(next.getMonth()).toBe(11);
    expect(next.getDate()).toBe(6);
    expect(next.getHours()).toBe(19);
    expect(next.getMinutes()).toBe(15);
    expect(next.getSeconds()).toBe(0);
  });

  it("always advances strictly to a future minute even when landing on a matching minute", () => {
    const parsed = parseCronExpression("*/5 * * * *");
    const after = new Date(2026, 11, 6, 19, 15, 0);
    const next = nextCronOccurrence(parsed, after);
    expect(next.getHours()).toBe(19);
    expect(next.getMinutes()).toBe(20);
  });

  it("supports ranges, lists, month/weekday names, and dow 7 as Sunday", () => {
    const parsed = parseCronExpression("30 9 * dec sun");
    // 2026-12-06 is Sunday; after 10:00 should jump to next Sunday 2026-12-13 09:30
    const next = nextCronOccurrence(parsed, new Date(2026, 11, 6, 10, 0, 0));
    expect(next.getFullYear()).toBe(2026);
    expect(next.getMonth()).toBe(11);
    expect(next.getDate()).toBe(13);
    expect(next.getHours()).toBe(9);
    expect(next.getMinutes()).toBe(30);

    const parsedSeven = parseCronExpression("0 8 * * 7");
    const nextSunday = nextCronOccurrence(parsedSeven, new Date(2026, 11, 6, 9, 0, 0));
    expect(nextSunday.getDay()).toBe(0);
    expect(nextSunday.getDate()).toBe(13);
  });

  it("uses POSIX OR semantics when both day-of-month and day-of-week are restricted", () => {
    // 15th of the month OR Mondays at 08:00
    const parsed = parseCronExpression("0 8 15 * 1");
    // 2026-12-06 is Sunday; Monday is Dec 7
    const next = nextCronOccurrence(parsed, new Date(2026, 11, 6, 9, 0, 0));
    expect(next.getDate()).toBe(7);
    expect(next.getDay()).toBe(1);
  });

  it("supports croner extensions like @hourly, last day of month (L), and explicit timezones", () => {
    const hourly = parseCronExpression("@hourly");
    const nextHour = nextCronOccurrence(hourly, new Date(2026, 11, 6, 19, 15, 0));
    expect(nextHour.getHours()).toBe(20);
    expect(nextHour.getMinutes()).toBe(0);

    const lastDay = parseCronExpression("0 9 L * *");
    const febEnd = nextCronOccurrence(lastDay, new Date(2026, 1, 1, 0, 0, 0));
    expect(febEnd.getMonth()).toBe(1);
    expect(febEnd.getDate()).toBe(28);

    const ny = parseCronExpression("0 9 * * *", { timezone: "America/New_York" });
    const nyNext = nextCronOccurrence(ny, new Date("2026-03-08T00:00:00Z"));
    // 2026-03-08 is US spring-forward DST day (UTC-4 after 02:00 EST -> 09:00 EDT = 13:00Z)
    expect(nyNext.toISOString()).toBe("2026-03-08T13:00:00.000Z");
  });

  it("rejects 6-field expressions, out-of-range values, and impossible dates", () => {
    expect(() => parseCronExpression("0 */5 * * * *")).toThrow(CronParseError);
    expect(() => parseCronExpression("60 * * * *")).toThrow(CronParseError);
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(CronParseError);
    expect(() => parseCronExpression("0 0 31 2 *")).toThrow(CronParseError);
  });

  it("formats concise cron summaries and falls back when overly verbose", () => {
    expect(formatCronSummary(parseCronExpression("*/2 * * * *"))).toBe("every 2 minutes");
    expect(formatCronSummary(parseCronExpression("30 23 * * *"))).toBe("at 23:30");
    expect(formatCronSummary(parseCronExpression("0 9 * * 1-5"))).toBe('cron "0 9 * * 1-5"');
  });
});
