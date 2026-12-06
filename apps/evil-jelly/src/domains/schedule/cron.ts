/**
 * Standard 5-field cron parsing and next-occurrence evaluation backed by `croner`.
 *
 * Uses `mode: "5-part"` (minute precision; rejects 6/7-part second-level expressions)
 * and `paused: true` so `croner` performs pure schedule calculation without owning OS timers.
 */

import { Cron } from "croner";

export interface ParsedCronExpression {
  readonly expression: string;
  readonly timezone?: string;
  /** Pure paused croner instance used only for nextRun calculations. */
  readonly job: Cron;
}

export class CronParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronParseError";
  }
}

export function parseCronExpression(
  rawExpression: string,
  options?: { timezone?: string },
): ParsedCronExpression {
  const expression = rawExpression.trim().replace(/\s+/g, " ");
  if (!expression) {
    throw new CronParseError(
      'Cron expression cannot be empty; expected a standard 5-field expression (e.g. "*/15 * * * *").',
    );
  }

  let job: Cron;
  try {
    job = new Cron(expression, {
      mode: "5-part",
      paused: true,
      domAndDow: false,
      ...(options?.timezone ? { timezone: options.timezone } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CronParseError(
      `Invalid 5-field cron expression "${rawExpression}": ${detail}. Expected format: 'minute hour day-of-month month day-of-week' (e.g. "*/15 * * * *").`,
    );
  }

  if (job.nextRun(new Date()) === null) {
    throw new CronParseError(`Cron expression "${rawExpression}" has no future matching date.`);
  }

  return {
    expression,
    ...(options?.timezone ? { timezone: options.timezone } : {}),
    job,
  };
}

/** Find the strictly next occurrence after `after` (respecting local timezone / DST rules). */
export function nextCronOccurrence(parsed: ParsedCronExpression, after: Date): Date {
  const next = parsed.job.nextRun(after);
  if (!next) {
    throw new CronParseError(
      `Cron expression "${parsed.expression}" has no future matching date after ${after.toISOString()}.`,
    );
  }
  return next;
}
