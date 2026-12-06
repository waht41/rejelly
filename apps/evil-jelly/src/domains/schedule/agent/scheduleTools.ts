import { augmentTool, equipTool, type ToolDefinition } from "@rejelly/core";
import { z } from "zod";
import { recordActiveToolOutcome } from "../../../shared/tool-observation/invocationContext";
import { evilJellyToolLoggerMiddleware } from "../../../shared/tool-observation/middleware";
import {
  DEFAULT_CRON_MAX_RUNS,
  MAX_CRON_RUNS,
  MAX_DELAY_SECONDS,
  MIN_DELAY_SECONDS,
  renderScheduleCancelledXml,
  renderScheduleCreatedXml,
  renderScheduleErrorXml,
  renderScheduleListXml,
  SCHEDULE_ID_PATTERN,
  ScheduleError,
} from "../model";
import type { SessionScheduleRuntime } from "../runtime";

const scheduleIdSchema = z
  .string()
  .regex(SCHEDULE_ID_PATTERN, "Expected a valid schedule id (e.g. sch_a1b2c3d4).");

const scheduleTriggerParameters = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("after"),
      delaySeconds: z
        .number()
        .int()
        .min(MIN_DELAY_SECONDS)
        .max(MAX_DELAY_SECONDS)
        .describe(
          `Seconds to wait before firing once (integer between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}).`,
        ),
      cancelOnUserInput: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "If true, automatically cancel this timer if the user sends a new message first.",
        ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("cron"),
      cron: z
        .string()
        .trim()
        .min(5)
        .max(100)
        .describe(
          "Standard 5-field cron expression in local time: 'minute hour day-of-month month day-of-week' " +
            "(e.g. '*/15 * * * *' for every 15 minutes, or '@hourly'). Seconds field is not supported.",
        ),
      maxRuns: z
        .number()
        .int()
        .min(1)
        .max(MAX_CRON_RUNS)
        .optional()
        .default(DEFAULT_CRON_MAX_RUNS)
        .describe(
          `Maximum number of times this cron may fire before auto-completing (default ${DEFAULT_CRON_MAX_RUNS}, max ${MAX_CRON_RUNS}).`,
        ),
    })
    .strict(),
]);

export const scheduleCreateParameters = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .describe("Short human-readable title shown in UI/logs (e.g. 'Check model training loss')."),
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(2000)
      .describe(
        "Self-contained wakeup instruction delivered back to you when the schedule fires. " +
          "Include exact file paths, checks, and completion/cancellation criteria so it stays actionable after context compaction.",
      ),
    trigger: scheduleTriggerParameters,
  })
  .strict();

export const scheduleManageParameters = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("list"),
      includeFinished: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include recently completed or cancelled schedules."),
    })
    .strict(),
  z
    .object({
      action: z.literal("cancel"),
      scheduleId: scheduleIdSchema.describe(
        "Opaque schedule id returned by schedule_create or list.",
      ),
      reason: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("Optional short cancellation reason (e.g. 'Download finished')."),
    })
    .strict(),
]);

function renderToolError(error: unknown, runtime: SessionScheduleRuntime): string {
  if (error instanceof ScheduleError) {
    recordActiveToolOutcome({ outcome: "failed", failureKind: error.code });
    return renderScheduleErrorXml(error.code, error.message, {
      active_count: String(runtime.activeCount()),
      max_active: String(runtime.maxActiveSchedules),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  recordActiveToolOutcome({ outcome: "failed", failureKind: "schedule_error" });
  return renderScheduleErrorXml("schedule_error", message);
}

export function createScheduleCreateTool(
  runtime: SessionScheduleRuntime,
): ToolDefinition<typeof scheduleCreateParameters> {
  return {
    name: "schedule_create",
    description:
      "Schedule a non-blocking session-scoped wakeup (one-shot 'after' timer or recurring 5-field 'cron'). " +
      "Use this instead of shell sleep or polling loops when monitoring long-running work such as model training or large downloads. " +
      "Returns immediately with a pseudo-XML confirmation; after scheduling, stop calling tools and end your turn to wait for the wakeup notification. " +
      "Schedules exist only for the current interactive session and are automatically cleared on /clear, /resume, or /exit.",
    parameters: scheduleCreateParameters,
    handler: async (input) => {
      try {
        const entry = runtime.create(input);
        return renderScheduleCreatedXml(entry, {
          nowMs: runtime.now(),
          activeCount: runtime.activeCount(),
          maxActive: runtime.maxActiveSchedules,
        });
      } catch (error) {
        return renderToolError(error, runtime);
      }
    },
  };
}

export function createScheduleManageTool(
  runtime: SessionScheduleRuntime,
): ToolDefinition<typeof scheduleManageParameters> {
  return {
    name: "schedule_manage",
    description:
      "List active session schedules or cancel one by scheduleId. " +
      "Always cancel a recurring cron schedule once the monitored job finishes or fails.",
    parameters: scheduleManageParameters,
    handler: async (input) => {
      try {
        if (input.action === "list") {
          const entries = runtime.list({ includeFinished: input.includeFinished });
          return renderScheduleListXml(entries, {
            nowMs: runtime.now(),
            activeCount: runtime.activeCount(),
            maxActive: runtime.maxActiveSchedules,
          });
        }
        const cancelled = runtime.cancel(input.scheduleId, input.reason);
        return renderScheduleCancelledXml(cancelled, {
          nowMs: runtime.now(),
          activeCount: runtime.activeCount(),
        });
      } catch (error) {
        return renderToolError(error, runtime);
      }
    },
  };
}

export interface EquipScheduleKitOptions {
  readonly runtime: SessionScheduleRuntime;
}

export function equipScheduleKit(options: EquipScheduleKitOptions): void {
  const tools: ToolDefinition[] = [
    createScheduleCreateTool(options.runtime),
    createScheduleManageTool(options.runtime),
  ] as unknown as ToolDefinition[];
  for (const tool of tools) {
    equipTool(augmentTool(tool, [evilJellyToolLoggerMiddleware]));
  }
}
