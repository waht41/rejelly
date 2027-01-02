import { createInterface } from "node:readline/promises";
import type { Message } from "@rejelly/core";
import { buildLegacyTranscript } from "../../../domains/session/projection/sessionHistoryProjection";
import {
  generateSessionId,
  type LegacyMigrationOptions,
  listSessions,
  loadSession,
  resumeSession,
  type SessionBudget,
  type SessionContextTokenAnchor,
  type SessionRecord,
  type SessionStoragePaths,
} from "../../../domains/session/repository/sessionStore";
import { countConversationTurns } from "../../../shared/conversation/compactionMessages";
import { getWorkspaceRoot } from "../../../shared/fs-policy/workspace-context";
import type { EvilJellyBindings } from "../../../shared/host/bindings";
import {
  emptySessionMcpState,
  type SessionMcpState,
} from "../../../shared/model/mcp/sessionMcpState";
import {
  RESUME_VISIBLE_TURNS,
  type TranscriptItem,
  tailTranscriptByInitialTurns,
} from "../../../shared/session/transcript";
import type { TurnRecoveryState } from "../turnRecovery";
import type { ConversationLoopControl } from "./runControl";

/** Request an in-run session switch, resolving an optional session picker first. */
export async function tryRequestResume(
  rawInput: string,
  currentSessionId: string | undefined,
  host: EvilJellyBindings,
  runLoopControl: ConversationLoopControl,
  storage: SessionStoragePaths = {},
): Promise<boolean> {
  const arg = rawInput.slice("/resume".length).trim();
  const workspaceRoot = getWorkspaceRoot();

  if (arg) {
    if (arg === currentSessionId) {
      host.logSystemEvent(`Session ${arg} is already current.\n`);
      return false;
    }
    if (!(await loadSession(workspaceRoot, arg, storage))) {
      host.logSystemEvent(`No saved session "${arg}" for this workspace.\n`);
      return false;
    }
    host.logSystemEvent(`Switching to session ${arg}…\n`);
    runLoopControl.request({ type: "resume", sessionId: arg });
    return true;
  }

  const sessions = (await listSessions(workspaceRoot, storage)).filter(
    (session) => session.id !== currentSessionId,
  );
  if (sessions.length === 0) {
    host.logSystemEvent("No other saved sessions for this workspace.\n");
    return false;
  }
  const options = sessions.map((session, index) => ({
    key: index < 9 ? String(index + 1) : "",
    label: `${new Date(session.updatedAt).toLocaleString()}  (${session.turns} turns)  ${session.title}`,
    value: session.id,
  }));
  options.push({ key: "x", label: "Cancel", value: "" });
  const chosen = await host.requestChoice({
    message: "Resume which session?",
    options,
    cancelValue: "",
  });
  if (!chosen) {
    host.logSystemEvent("Resume cancelled.\n");
    return false;
  }
  host.logSystemEvent(`Switching to session ${chosen}…\n`);
  runLoopControl.request({ type: "resume", sessionId: chosen });
  return true;
}

export interface SessionResumeSeed {
  activeContext: Message[];
  transcript: TranscriptItem[];
  totalTurns: number;
  budget: SessionBudget | undefined;
  contextTokenAnchor?: SessionContextTokenAnchor;
  recentUsage?: SessionRecord["recentUsage"];
  mcp: SessionMcpState;
  recovery?: TurnRecoveryState;
  warnings?: string[];
}

/**
 * Resolve which saved session (if any) to resume. With an explicit id, loads it (exit if missing).
 * Without an id, prints a numbered list and prompts. Returns undefined to start a fresh session
 * (no sessions, or the user cancelled the picker). Runs before Ink so the prompt has the terminal.
 */
async function resolveResumeSession(
  workspaceRoot: string,
  sessionId: string | undefined,
  migrationOptions: LegacyMigrationOptions,
): Promise<SessionRecord | undefined> {
  if (sessionId) {
    const record = await resumeSession(workspaceRoot, sessionId, migrationOptions);
    if (!record) {
      console.error(`--resume: no saved session "${sessionId}" for this workspace.`);
      process.exit(1);
    }
    return record;
  }
  const sessions = await listSessions(workspaceRoot, migrationOptions);
  if (sessions.length === 0) {
    console.log("No saved sessions for this workspace. Starting a new session.");
    return undefined;
  }
  const shown = sessions.slice(0, 20);
  console.log("Recent sessions:");
  shown.forEach((s, i) => {
    console.log(
      `  [${i + 1}] ${new Date(s.updatedAt).toLocaleString()}  (${s.turns} turns)  ${s.title}`,
    );
  });
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  let answer: string;
  try {
    answer = (await readline.question("Resume which? (number, empty to cancel): ")).trim();
  } finally {
    readline.close();
  }
  if (!answer) {
    return undefined;
  }
  const idx = Number.parseInt(answer, 10);
  if (Number.isNaN(idx) || idx < 1 || idx > shown.length) {
    console.error(`Invalid selection "${answer}". Starting a new session.`);
    return undefined;
  }
  return resumeSession(workspaceRoot, shown[idx - 1]!.id, migrationOptions);
}

function previewOf(text: string, maxLines = 6, maxChars = 600): string {
  const lines = text.split("\n").slice(0, maxLines).join("\n").slice(0, maxChars);
  return lines.length < text.length ? `${lines}\n...` : lines;
}

function toolSummary(toolName: string, args: string | undefined): string {
  const trimmedArgs = args?.trim();
  if (!trimmedArgs) {
    return `[Tools] ${toolName} (resumed)`;
  }
  const compactArgs = trimmedArgs.replace(/\s+/g, " ");
  const suffix = compactArgs.length > 120 ? `${compactArgs.slice(0, 117)}...` : compactArgs;
  return `[Tools] ${toolName} ${suffix} (resumed)`;
}

/** Convert one V1 snapshot into the context, display, count, and budget needed for resume. */
export function buildLegacyResumeSeed(
  messages: Message[],
  options: { totalTurns?: number; budget?: SessionBudget } = {},
): SessionResumeSeed {
  return {
    activeContext: messages,
    transcript: buildLegacyTranscript(messages),
    totalTurns: options.totalTurns ?? countConversationTurns(messages),
    budget: options.budget,
    mcp: emptySessionMcpState(),
  };
}

/** Convert either facade format into the context/display bundle consumed by the CLI. */
export function buildSessionResumeSeed(record: SessionRecord): SessionResumeSeed {
  const legacy = buildLegacyResumeSeed(record.messages, {
    totalTurns: record.meta.turns,
    budget: record.meta.budget,
  });
  return {
    ...legacy,
    ...(record.transcript ? { transcript: record.transcript } : {}),
    ...(record.contextTokenAnchor ? { contextTokenAnchor: record.contextTokenAnchor } : {}),
    ...(record.recentUsage ? { recentUsage: record.recentUsage } : {}),
    ...(record.warnings ? { warnings: record.warnings } : {}),
    ...(record.recovery
      ? {
          recovery: {
            status: record.recovery.status === "error" ? "failed" : "interrupted",
            reason: record.recovery.reason === "user_abort" ? "user_abort" : "session_recovery",
            strategy: "resume_with_context",
            stage: "agent",
            message:
              record.recovery.status === "error"
                ? "The latest saved Turn ended with an error."
                : "The latest saved Turn was interrupted.",
            toolActivity: record.recovery.hasUnknownToolOutcome ? "unknown" : "none",
            turnId: record.recovery.turnId,
            userMessage: record.recovery.userMessage,
            mcpServerIds: [],
          },
        }
      : {}),
    mcp: record.mcp,
  };
}

/**
 * Replays a prepared transcript into the Ink history, then marks the resume boundary. The seed is
 * already storage-version agnostic; V1/V2 conversion belongs in their respective seed builders.
 */
export function hydrateResumeSeed(
  bindings: EvilJellyBindings,
  sessionId: string,
  seed: SessionResumeSeed,
): void {
  const { transcript } = seed;
  const visibleTranscript = tailTranscriptByInitialTurns(transcript, RESUME_VISIBLE_TURNS);

  if (bindings.hydrateHistory) {
    bindings.hydrateHistory(transcript);
  } else {
    for (const item of visibleTranscript) {
      if (item.type === "user") {
        const actions = item.attachments?.map(
          (attachment) => `  -> ${attachment.action} ${attachment.label}`,
        );
        bindings.logUserMessage(
          actions?.length ? `${item.content}\n${actions.join("\n")}` : item.content,
        );
      } else if (item.type === "assistant") {
        bindings.logAssistantMessage(item.content);
      } else if (item.type === "system") {
        bindings.logSystemEvent(`${item.content}\n`);
      } else if (item.type === "tool") {
        const text = item.result ?? "";
        const toolName = item.toolName;
        bindings.logToolBlock({
          toolName,
          summary: item.summary ?? toolSummary(toolName, item.arguments),
          args: item.arguments,
          detail: item.detail,
          preview: previewOf(text),
          fullResult: text,
          ok: item.ok,
        });
      }
    }
  }
  const visibleTurns = new Set(
    visibleTranscript
      .filter((item) => item.type === "user" && item.inputKind !== "steer")
      .map((item) => item.turnId),
  ).size;
  const priorTurns = seed.totalTurns;
  if (priorTurns > visibleTurns) {
    bindings.logSystemEvent(
      `Showing the last ${visibleTurns} of ${priorTurns} prior turns; earlier history remains saved ` +
        "in the session transcript.\n",
    );
  }
  for (const warning of seed.warnings ?? []) {
    bindings.logSystemEvent(`Session warning: ${warning}\n`);
  }
  bindings.logSystemEvent(`Resumed session ${sessionId} (${priorTurns} prior turns).\n`);
  if (seed.recovery) {
    const toolWarning =
      seed.recovery.toolActivity === "unknown" ? " A tool outcome may be unknown." : "";
    bindings.logSystemEvent(
      `The latest Turn was ${seed.recovery.status}.${toolWarning} Use /continue to continue it.\n`,
    );
  }
}

export interface InitialSessionState {
  sessionId: string;
  resumeSeed: SessionResumeSeed | undefined;
}

export async function resolveInitialSession(options: {
  resume: boolean;
  resumeSessionId: string | undefined;
  appVersion: string;
  sessionStorage?: SessionStoragePaths;
}): Promise<InitialSessionState> {
  let sessionId = generateSessionId();
  let resumeSeed: SessionResumeSeed | undefined;

  if (options.resume) {
    const workspaceRoot = getWorkspaceRoot();
    const record = await resolveResumeSession(workspaceRoot, options.resumeSessionId, {
      originator: "evil-jelly-cli",
      appVersion: options.appVersion,
      ...options.sessionStorage,
    });
    if (record) {
      sessionId = record.meta.id;
      resumeSeed = buildSessionResumeSeed(record);
    }
  }

  return { sessionId, resumeSeed };
}
