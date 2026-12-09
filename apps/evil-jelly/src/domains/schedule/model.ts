import type { ScheduledWakeupEvent } from "../../shared/host/routerEvent";
import { renderPseudoXmlElement } from "../../shared/model/prompt/pseudoXml";

export const SCHEDULE_ID_PATTERN = /^sch_[a-zA-Z0-9_-]{4,32}$/;
export const DEFAULT_MAX_ACTIVE_SCHEDULES = 8;
export const DEFAULT_MAX_RETAINED_FINISHED = 20;
export const MIN_DELAY_SECONDS = 10;
export const MAX_DELAY_SECONDS = 7 * 24 * 3600;
export const DEFAULT_CRON_MAX_RUNS = 10;
export const MAX_CRON_RUNS = 100;

export type ScheduleErrorCode =
  | "invalid_cron"
  | "invalid_input"
  | "limit_exceeded"
  | "not_found"
  | "already_finished"
  | "disposed";

export class ScheduleError extends Error {
  readonly code: ScheduleErrorCode;

  constructor(code: ScheduleErrorCode, message: string) {
    super(message);
    this.name = "ScheduleError";
    this.code = code;
  }
}

export type ScheduleTrigger =
  | {
      readonly kind: "after";
      readonly delaySeconds: number;
      readonly cancelOnUserInput: boolean;
    }
  | {
      readonly kind: "cron";
      readonly cron: string;
      readonly summary: string;
      readonly maxRuns: number;
    };

export type ScheduleStatus = "active" | "completed" | "cancelled";

export interface ScheduleEntry {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly trigger: ScheduleTrigger;
  readonly status: ScheduleStatus;
  readonly firedCount: number;
  readonly maxRuns: number;
  readonly createdAt: number;
  readonly nextRunAt?: number;
  readonly lastFiredAt?: number;
  readonly finishedAt?: number;
  readonly cancelReason?: string;
}

export interface CreateScheduleInput {
  readonly label: string;
  readonly prompt: string;
  readonly trigger:
    | {
        readonly kind: "after";
        readonly delaySeconds: number;
        readonly cancelOnUserInput?: boolean;
      }
    | {
        readonly kind: "cron";
        readonly cron: string;
        readonly maxRuns?: number;
      };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Format a timestamp as local ISO-8601 with explicit UTC offset (e.g. 2026-12-06T20:00:00+08:00). */
export function formatLocalIso(timestampMs: number): string {
  const date = new Date(timestampMs);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const offsetHours = pad2(Math.floor(absOffset / 60));
  const offsetMins = pad2(absOffset % 60);
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `${sign}${offsetHours}:${offsetMins}`
  );
}

/** Format local timezone display label for environment instruction (cache-friendly, no wall time). */
export function formatLocalTimezoneLabel(nowMs = Date.now()): string {
  const date = new Date(nowMs);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  const offset = `UTC${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
  const iana = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return iana ? `${iana} (${offset})` : offset;
}

function entryAttributes(entry: ScheduleEntry): Record<string, string> {
  return {
    id: entry.id,
    label: entry.label,
    kind: entry.trigger.kind,
    status: entry.status,
    runs: `${entry.firedCount}/${entry.maxRuns}`,
    ...(entry.trigger.kind === "after"
      ? {
          delay_seconds: String(entry.trigger.delaySeconds),
          cancel_on_user_input: String(entry.trigger.cancelOnUserInput),
        }
      : {
          cron: entry.trigger.cron,
        }),
    ...(entry.nextRunAt !== undefined ? { next_run_at: formatLocalIso(entry.nextRunAt) } : {}),
    ...(entry.lastFiredAt !== undefined
      ? { last_fired_at: formatLocalIso(entry.lastFiredAt) }
      : {}),
    ...(entry.finishedAt !== undefined ? { finished_at: formatLocalIso(entry.finishedAt) } : {}),
    ...(entry.cancelReason ? { cancel_reason: entry.cancelReason } : {}),
  };
}

export function renderScheduleCreatedXml(
  entry: ScheduleEntry,
  options: { nowMs: number; activeCount: number; maxActive: number },
): string {
  const guidance =
    entry.trigger.kind === "cron"
      ? "Schedule registered. Stop calling tools and end your turn now to wait for wakeup notifications; do not sleep or poll. Cancel it with schedule_manage once the monitored task reaches a terminal state."
      : "Schedule registered. Stop calling tools and end your turn now to wait for the wakeup notification; do not sleep or poll.";
  return renderPseudoXmlElement("schedule_created", guidance, {
    ...entryAttributes(entry),
    now: formatLocalIso(options.nowMs),
    active_count: String(options.activeCount),
    max_active: String(options.maxActive),
  });
}

export function renderScheduleListXml(
  entries: readonly ScheduleEntry[],
  options: { nowMs: number; activeCount: number; maxActive: number },
): string {
  const body =
    entries.length === 0
      ? "(none)"
      : entries
          .map((entry) => renderPseudoXmlElement("schedule", entry.prompt, entryAttributes(entry)))
          .join("\n");
  return renderPseudoXmlElement("schedule_list", body, {
    now: formatLocalIso(options.nowMs),
    count: String(entries.length),
    active_count: String(options.activeCount),
    max_active: String(options.maxActive),
  });
}

export function renderScheduleCancelledXml(
  entry: ScheduleEntry,
  options: { nowMs: number; activeCount: number },
): string {
  const body = entry.cancelReason
    ? `Schedule cancelled (${entry.cancelReason}).`
    : "Schedule cancelled.";
  return renderPseudoXmlElement("schedule_cancelled", body, {
    ...entryAttributes(entry),
    now: formatLocalIso(options.nowMs),
    active_count: String(options.activeCount),
  });
}

export function renderScheduleErrorXml(
  code: string,
  message: string,
  extraAttributes?: Readonly<Record<string, string>>,
): string {
  return renderPseudoXmlElement("schedule_error", message, {
    code,
    ...(extraAttributes ?? {}),
  });
}

export function renderScheduledWakeupXml(
  event: ScheduledWakeupEvent,
  options?: { deliveredAtMs?: number },
): string {
  const firedAtMs = event.firedAtMs ?? Date.parse(event.firedAtIso);
  const delayedSeconds =
    options?.deliveredAtMs !== undefined && Number.isFinite(firedAtMs)
      ? Math.floor((options.deliveredAtMs - firedAtMs) / 1000)
      : 0;
  return renderPseudoXmlElement("scheduled_wakeup", event.prompt, {
    id: event.scheduleId,
    label: event.label,
    kind: event.triggerKind,
    run: `${event.runNumber}/${event.maxRuns}`,
    final: String(event.final),
    fired_at: event.firedAtIso,
    ...(delayedSeconds >= 1 && options?.deliveredAtMs !== undefined
      ? {
          delivered_at: formatLocalIso(options.deliveredAtMs),
          delayed_seconds: String(delayedSeconds),
        }
      : {}),
    ...(event.coalescedCount && event.coalescedCount > 1
      ? { coalesced_runs: String(event.coalescedCount) }
      : {}),
    ...(event.nextRunAtIso ? { next_run_at: event.nextRunAtIso } : {}),
  });
}
