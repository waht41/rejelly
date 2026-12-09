import { formatLocalIso, type ScheduleEntry, ScheduleError } from "../../domains/schedule/model";
import type { SessionScheduleRuntime } from "../../domains/schedule/runtime";

export interface ScheduleCommandPorts {
  readonly runtime?: SessionScheduleRuntime;
  logSystem(message: string): void;
}

type ScheduleLocalCommand =
  | { kind: "list"; includeFinished: boolean }
  | { kind: "cancel"; id: string }
  | { kind: "clear" }
  | { kind: "invalid"; message: string };

const USAGE =
  "Usage:\n" +
  "  /schedule [list [--all]]         List active session schedules\n" +
  "  /schedule cancel <id>            Cancel a schedule by id\n" +
  "  /schedule clear                  Cancel all active schedules\n" +
  "  /schedule <when> <instruction>   Ask the agent to register a schedule (e.g. /schedule in 10m check train.log)";

function parseScheduleLocalCommand(rawInput: string): ScheduleLocalCommand | null {
  const trimmed = rawInput.trim();
  const args = trimmed.split(/\s+/);
  if (args[0]?.toLowerCase() !== "/schedule") return null;
  if (args.length === 1) return { kind: "list", includeFinished: false };

  const sub = args[1]?.toLowerCase();
  if (sub === "list") {
    if (args.length === 2) return { kind: "list", includeFinished: false };
    if (args.length === 3 && (args[2] === "--all" || args[2] === "-a")) {
      return { kind: "list", includeFinished: true };
    }
    return { kind: "invalid", message: "Usage: /schedule list [--all]" };
  }
  if (sub === "cancel") {
    return args.length === 3 && args[2]
      ? { kind: "cancel", id: args[2] }
      : { kind: "invalid", message: "Usage: /schedule cancel <id>" };
  }
  if (sub === "clear") {
    return args.length === 2
      ? { kind: "clear" }
      : { kind: "invalid", message: "Usage: /schedule clear" };
  }
  if (sub === "help" || sub === "--help" || sub === "-h") {
    return { kind: "invalid", message: USAGE };
  }
  return null;
}

export function isScheduleLocalCommand(rawInput: string): boolean {
  return parseScheduleLocalCommand(rawInput) !== null;
}

/**
 * Matches `/schedule <when> <task>` invocations that should be routed to the agent
 * so the model can parse natural timing and call `schedule_create`.
 */
export function isSchedulePromptCommand(rawInput: string): boolean {
  const trimmed = rawInput.trim();
  const args = trimmed.split(/\s+/);
  if (args[0]?.toLowerCase() !== "/schedule") return false;
  if (args.length < 2) return false;
  return parseScheduleLocalCommand(rawInput) === null;
}

export function buildSchedulePromptText(rawInput: string): string {
  const requestBody = rawInput
    .trim()
    .replace(/^\/schedule\s+/i, "")
    .trim();
  return (
    `The user invoked /schedule with the following request: ${requestBody}\n\n` +
    "Use the `schedule_create` tool to register this schedule (choosing 'after' for a one-shot delay or 5-field 'cron' for a recurring cadence, with a clear self-contained prompt and label). " +
    "After registering, briefly confirm the schedule id, cadence, and next run time, then end your turn without sleeping or polling."
  );
}

function formatTriggerSummary(entry: ScheduleEntry): string {
  if (entry.trigger.kind === "after") {
    return `after ${entry.trigger.delaySeconds}s`;
  }
  return `cron "${entry.trigger.cron}"`;
}

function formatEntryLine(entry: ScheduleEntry): string {
  const next = entry.nextRunAt !== undefined ? `, next: ${formatLocalIso(entry.nextRunAt)}` : "";
  const reason = entry.cancelReason ? `, reason: ${entry.cancelReason}` : "";
  return `- [${entry.id}] ${entry.label} (${formatTriggerSummary(entry)}, ${entry.status}, runs ${entry.firedCount}/${entry.maxRuns}${next}${reason})`;
}

export function handleScheduleCommand(rawInput: string, ports: ScheduleCommandPorts): void {
  const command = parseScheduleLocalCommand(rawInput);
  if (!command) return;
  if (command.kind === "invalid") {
    ports.logSystem(`${command.message}\n`);
    return;
  }
  if (!ports.runtime) {
    ports.logSystem("Session schedules are unavailable in this runtime.\n");
    return;
  }

  try {
    if (command.kind === "list") {
      const entries = ports.runtime.list({ includeFinished: command.includeFinished });
      const activeCount = ports.runtime.activeCount();
      if (entries.length === 0) {
        ports.logSystem(
          `Schedules (0/${ports.runtime.maxActiveSchedules} active)\n- (none)\n${USAGE}\n`,
        );
        return;
      }
      const lines = entries.map(formatEntryLine).join("\n");
      ports.logSystem(
        `Schedules (${activeCount}/${ports.runtime.maxActiveSchedules} active)\n${lines}\n`,
      );
      return;
    }

    if (command.kind === "cancel") {
      const cancelled = ports.runtime.cancel(command.id, "cancelled by user (/schedule cancel)");
      ports.logSystem(`Cancelled schedule ${cancelled.id} (${cancelled.label}).\n`);
      return;
    }

    const count = ports.runtime.cancelAll("cancelled by user (/schedule clear)");
    ports.logSystem(
      count === 0
        ? "No active schedules to clear.\n"
        : `Cleared ${count} active schedule${count === 1 ? "" : "s"}.\n`,
    );
  } catch (error) {
    if (error instanceof ScheduleError) {
      ports.logSystem(`Schedule command failed (${error.code}): ${error.message}\n`);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    ports.logSystem(`Schedule command failed: ${message}\n`);
  }
}
