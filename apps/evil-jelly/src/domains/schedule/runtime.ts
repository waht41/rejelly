import { randomBytes } from "node:crypto";
import type { ScheduledWakeupEvent } from "../../shared/host/routerEvent";
import {
  CronParseError,
  formatCronSummary,
  nextCronOccurrence,
  type ParsedCronExpression,
  parseCronExpression,
} from "./cron";
import {
  type CreateScheduleInput,
  DEFAULT_CRON_MAX_RUNS,
  DEFAULT_MAX_ACTIVE_SCHEDULES,
  DEFAULT_MAX_RETAINED_FINISHED,
  formatLocalIso,
  MAX_CRON_RUNS,
  MAX_DELAY_SECONDS,
  MIN_DELAY_SECONDS,
  type ScheduleEntry,
  ScheduleError,
  type ScheduleTrigger,
} from "./model";

export const SCHEDULE_RUNTIME_PROVIDER_KEY = "evil_jelly.schedule_runtime";

/** Node timers overflow signed 32-bit int (~24.8 days); chunk longer delays safely. */
const MAX_SAFE_TIMEOUT_MS = 2_147_483_000;

export interface ScheduleTimerHandle {
  unref?: () => void;
}

export interface SessionScheduleRuntimeOptions {
  readonly onFire: (event: ScheduledWakeupEvent) => void;
  readonly onChange?: (active: readonly ScheduleEntry[]) => void;
  readonly maxActiveSchedules?: number;
  readonly maxRetainedFinished?: number;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export interface SessionScheduleRuntime {
  readonly maxActiveSchedules: number;
  now(): number;
  create(input: CreateScheduleInput): ScheduleEntry;
  list(options?: { includeFinished?: boolean }): ScheduleEntry[];
  get(id: string): ScheduleEntry | undefined;
  cancel(id: string, reason?: string): ScheduleEntry;
  cancelAll(reason?: string): number;
  /** Cancel active one-shot timers marked cancelOnUserInput=true. Returns cancelled entries. */
  onUserInput(): ScheduleEntry[];
  activeCount(): number;
  dispose(): void;
}

interface LiveScheduleRecord {
  id: string;
  label: string;
  prompt: string;
  trigger: ScheduleTrigger;
  parsedCron?: ParsedCronExpression;
  status: "active" | "completed" | "cancelled";
  firedCount: number;
  maxRuns: number;
  createdAt: number;
  nextRunAt?: number;
  lastFiredAt?: number;
  finishedAt?: number;
  cancelReason?: string;
  timerHandle?: unknown;
}

function toSnapshot(record: LiveScheduleRecord): ScheduleEntry {
  return {
    id: record.id,
    label: record.label,
    prompt: record.prompt,
    trigger: record.trigger,
    status: record.status,
    firedCount: record.firedCount,
    maxRuns: record.maxRuns,
    createdAt: record.createdAt,
    ...(record.nextRunAt !== undefined ? { nextRunAt: record.nextRunAt } : {}),
    ...(record.lastFiredAt !== undefined ? { lastFiredAt: record.lastFiredAt } : {}),
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
    ...(record.cancelReason !== undefined ? { cancelReason: record.cancelReason } : {}),
  };
}

function generateScheduleId(): string {
  return `sch_${randomBytes(4).toString("hex")}`;
}

export function createSessionScheduleRuntime(
  options: SessionScheduleRuntimeOptions,
): SessionScheduleRuntime {
  const maxActiveSchedules = options.maxActiveSchedules ?? DEFAULT_MAX_ACTIVE_SCHEDULES;
  const maxRetainedFinished = options.maxRetainedFinished ?? DEFAULT_MAX_RETAINED_FINISHED;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer =
    options.clearTimer ??
    ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const active = new Map<string, LiveScheduleRecord>();
  const finished: ScheduleEntry[] = [];
  let disposed = false;

  const ensureNotDisposed = (): void => {
    if (disposed) {
      throw new ScheduleError("disposed", "Schedule runtime has been disposed for this session.");
    }
  };

  const clearRecordTimer = (record: LiveScheduleRecord): void => {
    if (record.timerHandle !== undefined) {
      clearTimer(record.timerHandle);
      record.timerHandle = undefined;
    }
  };

  const listActive = (): ScheduleEntry[] =>
    [...active.values()]
      .map(toSnapshot)
      .sort((left, right) => (left.nextRunAt ?? 0) - (right.nextRunAt ?? 0));

  const notifyChange = (): void => {
    options.onChange?.(listActive());
  };

  const archiveFinished = (record: LiveScheduleRecord): ScheduleEntry => {
    clearRecordTimer(record);
    active.delete(record.id);
    const snapshot = toSnapshot(record);
    finished.push(snapshot);
    if (finished.length > maxRetainedFinished) {
      finished.splice(0, finished.length - maxRetainedFinished);
    }
    return snapshot;
  };

  const armRecord = (record: LiveScheduleRecord, targetMs: number): void => {
    clearRecordTimer(record);
    record.nextRunAt = targetMs;
    const remainingMs = targetMs - now();
    if (remainingMs > MAX_SAFE_TIMEOUT_MS) {
      record.timerHandle = setTimer(() => {
        if (disposed || record.status !== "active") return;
        armRecord(record, targetMs);
      }, MAX_SAFE_TIMEOUT_MS);
      return;
    }
    record.timerHandle = setTimer(
      () => {
        if (disposed || record.status !== "active") return;
        const currentMs = now();
        if (currentMs < targetMs) {
          // OS timers (notably Windows/libuv) can wake up a few milliseconds before targetMs.
          // Re-arm for the remaining delta so we never fire early or re-match the same cron slot.
          armRecord(record, targetMs);
          return;
        }
        record.timerHandle = undefined;
        fireRecord(record, targetMs, currentMs);
      },
      Math.max(1, remainingMs),
    );
  };

  const fireRecord = (
    record: LiveScheduleRecord,
    scheduledTargetMs: number,
    firedAtMs: number,
  ): void => {
    record.firedCount += 1;
    record.lastFiredAt = firedAtMs;
    const isFinal = record.firedCount >= record.maxRuns;
    let nextRunAtMs: number | undefined;

    if (isFinal) {
      record.status = "completed";
      record.nextRunAt = undefined;
      record.finishedAt = firedAtMs;
      archiveFinished(record);
    } else if (record.trigger.kind === "cron" && record.parsedCron) {
      try {
        // Advance strictly past both the actual fire time and the scheduled slot target
        // to stay immune to minor wall-clock drift.
        const nextReferenceMs = Math.max(firedAtMs, scheduledTargetMs);
        const nextBase = nextCronOccurrence(record.parsedCron, new Date(nextReferenceMs));
        nextRunAtMs = nextBase.getTime();
        armRecord(record, nextRunAtMs);
      } catch {
        record.status = "completed";
        record.nextRunAt = undefined;
        record.finishedAt = firedAtMs;
        archiveFinished(record);
      }
    }

    const event: ScheduledWakeupEvent = {
      kind: "scheduled_wakeup",
      scheduleId: record.id,
      label: record.label,
      triggerKind: record.trigger.kind,
      prompt: record.prompt,
      runNumber: record.firedCount,
      maxRuns: record.maxRuns,
      final: isFinal || nextRunAtMs === undefined,
      firedAtIso: formatLocalIso(firedAtMs),
      firedAtMs,
      ...(nextRunAtMs !== undefined ? { nextRunAtIso: formatLocalIso(nextRunAtMs) } : {}),
    };
    notifyChange();
    options.onFire(event);
  };

  return {
    maxActiveSchedules,
    now,

    create(input) {
      ensureNotDisposed();
      if (active.size >= maxActiveSchedules) {
        throw new ScheduleError(
          "limit_exceeded",
          `Active schedule limit reached (${maxActiveSchedules}). Cancel an existing schedule before creating another.`,
        );
      }
      const label = input.label.trim();
      const prompt = input.prompt.trim();
      if (!label || !prompt) {
        throw new ScheduleError("invalid_input", "Both label and prompt must be non-empty.");
      }

      const createdAt = now();
      let trigger: ScheduleTrigger;
      let parsedCron: ParsedCronExpression | undefined;
      let maxRuns: number;
      let firstRunAt: number;

      if (input.trigger.kind === "after") {
        const delaySeconds = input.trigger.delaySeconds;
        if (
          !Number.isInteger(delaySeconds) ||
          delaySeconds < MIN_DELAY_SECONDS ||
          delaySeconds > MAX_DELAY_SECONDS
        ) {
          throw new ScheduleError(
            "invalid_input",
            `delaySeconds must be an integer between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}.`,
          );
        }
        trigger = {
          kind: "after",
          delaySeconds,
          cancelOnUserInput: Boolean(input.trigger.cancelOnUserInput),
        };
        maxRuns = 1;
        firstRunAt = createdAt + delaySeconds * 1000;
      } else {
        const requestedMaxRuns = input.trigger.maxRuns ?? DEFAULT_CRON_MAX_RUNS;
        if (
          !Number.isInteger(requestedMaxRuns) ||
          requestedMaxRuns < 1 ||
          requestedMaxRuns > MAX_CRON_RUNS
        ) {
          throw new ScheduleError(
            "invalid_input",
            `maxRuns must be an integer between 1 and ${MAX_CRON_RUNS}.`,
          );
        }
        try {
          parsedCron = parseCronExpression(input.trigger.cron);
        } catch (error) {
          if (error instanceof CronParseError) {
            throw new ScheduleError("invalid_cron", error.message);
          }
          throw error;
        }
        trigger = {
          kind: "cron",
          cron: parsedCron.expression,
          summary: formatCronSummary(parsedCron),
          maxRuns: requestedMaxRuns,
        };
        maxRuns = requestedMaxRuns;
        firstRunAt = nextCronOccurrence(parsedCron, new Date(createdAt)).getTime();
      }

      let id = generateScheduleId();
      while (active.has(id)) {
        id = generateScheduleId();
      }

      const record: LiveScheduleRecord = {
        id,
        label,
        prompt,
        trigger,
        ...(parsedCron ? { parsedCron } : {}),
        status: "active",
        firedCount: 0,
        maxRuns,
        createdAt,
      };
      active.set(id, record);
      armRecord(record, firstRunAt);
      const snapshot = toSnapshot(record);
      notifyChange();
      return snapshot;
    },

    list(listOptions) {
      const activeEntries = listActive();
      if (!listOptions?.includeFinished) {
        return activeEntries;
      }
      const recentFinished = [...finished].reverse();
      return [...activeEntries, ...recentFinished];
    },

    get(id) {
      const live = active.get(id);
      if (live) return toSnapshot(live);
      return finished.find((entry) => entry.id === id);
    },

    cancel(id, reason) {
      ensureNotDisposed();
      const live = active.get(id);
      if (!live) {
        const previous = finished.find((entry) => entry.id === id);
        if (previous) {
          throw new ScheduleError(
            "already_finished",
            `Schedule ${id} is already ${previous.status}.`,
          );
        }
        throw new ScheduleError("not_found", `Schedule not found: ${id}`);
      }
      live.status = "cancelled";
      live.nextRunAt = undefined;
      live.finishedAt = now();
      if (reason?.trim()) {
        live.cancelReason = reason.trim();
      }
      const cancelled = archiveFinished(live);
      notifyChange();
      return cancelled;
    },

    cancelAll(reason) {
      const records = [...active.values()];
      const finishedAt = now();
      for (const record of records) {
        record.status = "cancelled";
        record.nextRunAt = undefined;
        record.finishedAt = finishedAt;
        if (reason?.trim()) {
          record.cancelReason = reason.trim();
        }
        archiveFinished(record);
      }
      if (records.length > 0) {
        notifyChange();
      }
      return records.length;
    },

    onUserInput() {
      if (disposed) return [];
      const cancelled: ScheduleEntry[] = [];
      const finishedAt = now();
      for (const record of [...active.values()]) {
        if (record.trigger.kind === "after" && record.trigger.cancelOnUserInput) {
          record.status = "cancelled";
          record.nextRunAt = undefined;
          record.finishedAt = finishedAt;
          record.cancelReason = "cancelled by user input";
          cancelled.push(archiveFinished(record));
        }
      }
      if (cancelled.length > 0) {
        notifyChange();
      }
      return cancelled;
    },

    activeCount() {
      return active.size;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const record of active.values()) {
        clearRecordTimer(record);
      }
      active.clear();
      notifyChange();
    },
  };
}
