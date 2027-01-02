import type { Message } from "@rejelly/core";
import {
  isCompactionBridgeMessage,
  unwrapPriorUserMessageText,
} from "../../../shared/conversation/compactionMessages";
import { messageContentToText } from "../../../shared/model/message/content";
import {
  projectFrozenUserInputDisplay,
  projectFrozenUserInputPlainText,
  projectFrozenUserInputSummary,
} from "../../../shared/model/prompt/frozenUserInput";
import { SESSION_BLOB_SCHEME, sessionBlobRefSchema } from "../../../shared/session/blobContract";
import { addCall, type RecentUsage } from "../../../shared/session/recentUsage";
import {
  type TranscriptImage,
  type TranscriptItem,
  tailTranscriptByInitialTurns,
} from "../../../shared/session/transcript";
import { registerMessageToolOutcome } from "../../../shared/tool-observation/messageOutcome";
import type { ToolExecutionOutcomeRecord } from "../../../shared/tool-observation/model";
import { getLegacyUserInputDisplay } from "../model/frozenUserInput";
import type { SessionBudgetData, ToolObservationRecordedEvent } from "../model/sessionEvents";
import type { SessionContextTokenAnchor, SessionRecoveryCandidate } from "../model/sessionTypes";
import {
  getSessionImageBlobMetadata,
  type StoredSessionMessage,
} from "../model/storedSessionMessage";
import { UNKNOWN_TOOL_OUTCOME_CONTENT } from "./sessionRecovery";
import type { PreparedSessionReplay } from "./sessionReplay";

export interface BuildTranscriptOptions {
  tailTurns?: number;
  includeCompactionBoundaries?: boolean;
}

/**
 * Recovery is a projection, not a retry policy. Dangling calls receive synthetic unknown-outcome
 * results solely to keep provider message ordering valid; no tool is executed during resume.
 */
function closeDanglingToolCalls(messages: StoredSessionMessage[]): StoredSessionMessage[] {
  const output: StoredSessionMessage[] = [];
  const pending = new Map<string, number>();

  const appendUnknownOutcomes = () => {
    for (const [toolCallId, count] of pending) {
      for (let index = 0; index < count; index += 1) {
        output.push({
          role: "tool",
          tool_call_id: toolCallId,
          content: UNKNOWN_TOOL_OUTCOME_CONTENT,
          extra: { rejelly: { kind: "session_recovery" } },
        });
      }
    }
    pending.clear();
  };

  for (const message of messages) {
    if (message.role !== "tool") {
      appendUnknownOutcomes();
    }
    output.push(message);
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) {
        pending.set(call.id, (pending.get(call.id) ?? 0) + 1);
      }
    } else if (message.role === "tool" && message.tool_call_id) {
      const count = pending.get(message.tool_call_id) ?? 0;
      if (count <= 1) {
        pending.delete(message.tool_call_id);
      } else {
        pending.set(message.tool_call_id, count - 1);
      }
    }
  }
  appendUnknownOutcomes();
  return output;
}

export function buildLatestRecoveryCandidate(
  replay: PreparedSessionReplay,
): SessionRecoveryCandidate | undefined {
  let latest:
    | {
        turnId: string;
        userMessage: StoredSessionMessage;
        status?: "completed" | "interrupted" | "error";
        recovered?: boolean;
        pendingToolCalls: Set<string>;
      }
    | undefined;

  for (const event of replay.events) {
    if (event.type === "user_input_recorded" && event.inputKind === "initial") {
      latest = {
        turnId: event.turnId,
        userMessage: event.runtimeMessage,
        pendingToolCalls: new Set(),
      };
      continue;
    }
    if (
      event.type === "message_recorded" &&
      event.source.kind === "user_input" &&
      event.source.inputKind === "initial"
    ) {
      latest = {
        turnId: event.turnId,
        userMessage: event.message,
        pendingToolCalls: new Set(),
      };
      continue;
    }
    if (!latest || event.turnId !== latest.turnId) continue;
    if (event.type === "message_recorded") {
      if (event.message.role === "assistant") {
        for (const call of event.message.tool_calls ?? []) latest.pendingToolCalls.add(call.id);
      } else if (event.message.role === "tool" && event.message.tool_call_id) {
        latest.pendingToolCalls.delete(event.message.tool_call_id);
      }
      continue;
    }
    if (event.type === "turn_completed") {
      latest.status = event.status;
      latest.recovered = event.recovered;
    }
  }

  if (!latest || latest.status === "completed" || replay.withdrawnTurnIds.has(latest.turnId))
    return undefined;
  const status = latest.status ?? "interrupted";
  return {
    turnId: latest.turnId,
    status,
    reason:
      latest.status === "error"
        ? "session_error"
        : latest.status === undefined || latest.recovered
          ? "process_interrupted"
          : "user_abort",
    userMessage: latest.userMessage,
    hasUnknownToolOutcome: latest.pendingToolCalls.size > 0,
  };
}

interface ReplayedToolOutcome {
  message?: StoredSessionMessage;
  outcome?: ToolExecutionOutcomeRecord;
  ownerReported?: boolean;
}

export function buildStoredActiveContext(replay: PreparedSessionReplay): StoredSessionMessage[] {
  // message_recorded grows the current model context, while context_compacted resets only this
  // projection. Transcript construction below continues reading the original message events.
  let messages: StoredSessionMessage[] = [];
  const openTurns = new Set<string>();
  let needsRecovery = false;
  const toolBatches = new Map<string, Map<string, ReplayedToolOutcome>>();

  for (const event of replay.events) {
    if (
      (event.type === "user_input_recorded" || event.type === "message_recorded") &&
      replay.withdrawnTurnIds.has(event.turnId)
    )
      continue;
    switch (event.type) {
      case "legacy_snapshot":
        messages = [...event.messages];
        toolBatches.clear();
        break;
      case "message_recorded": {
        // Keep host-only associations local to this projection, not the shared replay input.
        const message = event.message.role === "tool" ? { ...event.message } : event.message;
        messages.push(message);
        if (message.role === "assistant") {
          const batch = new Map<string, ReplayedToolOutcome>();
          const duplicates = new Set<string>();
          for (const call of message.tool_calls ?? []) {
            if (batch.has(call.id)) duplicates.add(call.id);
            batch.set(call.id, {});
          }
          for (const id of duplicates) batch.delete(id);
          toolBatches.set(event.turnId, batch);
        } else if (message.role === "tool" && message.tool_call_id) {
          const slot = toolBatches.get(event.turnId)?.get(message.tool_call_id);
          if (slot) {
            slot.message = message;
            if (slot.outcome) registerMessageToolOutcome(message, slot.outcome);
          }
        }
        if (event.source.kind === "user_input" && event.source.inputKind === "initial") {
          openTurns.add(event.turnId);
        }
        break;
      }
      case "user_input_recorded":
        messages.push(event.runtimeMessage);
        if (event.inputKind === "initial") {
          openTurns.add(event.turnId);
        }
        break;
      case "context_compacted":
        messages = [...event.replacementHistory];
        toolBatches.clear();
        break;
      case "tool_observation_recorded":
      case "tool_call_completed": {
        if (!event.turnId || !event.outcome) break;
        const slot = toolBatches.get(event.turnId)?.get(event.toolCallId);
        if (!slot || (slot.ownerReported && event.type === "tool_call_completed")) break;
        // The owner observation is authoritative; completion is the fallback projection.
        slot.ownerReported = event.type === "tool_observation_recorded";
        slot.outcome = {
          outcome: event.outcome,
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.failureKind ? { failureKind: event.failureKind } : {}),
        };
        if (slot.message) registerMessageToolOutcome(slot.message, slot.outcome);
        break;
      }
      case "turn_completed":
        toolBatches.delete(event.turnId);
        openTurns.delete(event.turnId);
        if (event.status !== "completed" && !event.inputWithdrawn) {
          needsRecovery = true;
        }
        break;
      default:
        break;
    }
  }

  return openTurns.size > 0 || needsRecovery ? closeDanglingToolCalls(messages) : messages;
}

function assistantDisplayText(text: string): string {
  try {
    const parsed = JSON.parse(text) as { reply?: unknown };
    if (parsed && typeof parsed.reply === "string") {
      return parsed.reply;
    }
  } catch {
    // Plain assistant text is already display-ready.
  }
  return text;
}

function userTranscriptText(message: Message, legacy: boolean): string {
  const display = getLegacyUserInputDisplay(message);
  if (display) {
    return display.text;
  }
  const text = messageContentToText(message.content);
  return legacy ? unwrapPriorUserMessageText(text) : text.trim();
}

function transcriptImages(message: Message): TranscriptImage[] | undefined {
  if (!Array.isArray(message.content)) {
    return undefined;
  }
  const metadata = getSessionImageBlobMetadata(message);
  const images: TranscriptImage[] = [];
  for (const part of message.content) {
    if (part.type !== "image" || !part.image.url.startsWith(SESSION_BLOB_SCHEME)) {
      continue;
    }
    const blobRef = sessionBlobRefSchema.parse(part.image.url);
    const blob = metadata[blobRef];
    if (!blob) {
      throw new Error(`Missing metadata for transcript image ${part.image.url}`);
    }
    images.push({
      blobRef,
      ...(part.image.detail ? { detail: part.image.detail } : {}),
      metadata: blob,
    });
  }
  return images.length > 0 ? images : undefined;
}

function appendTranscriptMessage(
  items: TranscriptItem[],
  pendingTools: Map<string, Extract<TranscriptItem, { type: "tool" }>>,
  toolItems: Map<string, Extract<TranscriptItem, { type: "tool" }>>,
  message: Message,
  identity: { seq: number; turnId: string; suffix: string; legacy: boolean },
  inputKind?: "initial" | "steer",
): void {
  if (isCompactionBridgeMessage(message)) {
    return;
  }
  if (message.role === "user") {
    const content = userTranscriptText(message, identity.legacy);
    if (content) {
      const display = getLegacyUserInputDisplay(message);
      const images = identity.legacy ? undefined : transcriptImages(message);
      items.push({
        id: `${identity.seq}:${identity.suffix}:user`,
        type: "user",
        turnId: identity.turnId,
        seq: identity.seq,
        content,
        ...(inputKind ? { inputKind } : {}),
        ...(display?.attachments.length ? { attachments: [...display.attachments] } : {}),
        ...(images ? { images } : {}),
      });
    }
    return;
  }
  if (message.role === "assistant") {
    const text = messageContentToText(message.content).trim();
    if (text) {
      items.push({
        id: `${identity.seq}:${identity.suffix}:assistant`,
        type: "assistant",
        turnId: identity.turnId,
        seq: identity.seq,
        content: assistantDisplayText(text),
        ...(message.tool_calls?.length ? { hasToolCalls: true as const } : {}),
      });
    }
    const calls = message.tool_calls ?? [];
    if (calls.length > 1) {
      items.push({
        id: `${identity.seq}:${identity.suffix}:tool-round`,
        type: "tool_round",
        turnId: identity.turnId,
        seq: identity.seq,
        calls: calls.length,
      });
    }
    for (const [index, call] of calls.entries()) {
      const item: Extract<TranscriptItem, { type: "tool" }> = {
        id: `${identity.seq}:${identity.suffix}:tool:${index}`,
        type: "tool",
        turnId: identity.turnId,
        seq: identity.seq,
        toolCallId: call.id,
        toolName: call.name,
        arguments: call.arguments,
        ok: false,
      };
      items.push(item);
      pendingTools.set(call.id, item);
      toolItems.set(call.id, item);
    }
    return;
  }
  if (message.role === "tool") {
    const result = messageContentToText(message.content).trim();
    const resultImages = identity.legacy ? undefined : transcriptImages(message);
    const existing = message.tool_call_id ? pendingTools.get(message.tool_call_id) : undefined;
    if (existing) {
      existing.result = result;
      existing.resultImages = resultImages;
      existing.ok = !result.startsWith("[Tool execution outcome is unknown");
      pendingTools.delete(existing.toolCallId);
      return;
    }
    const item: Extract<TranscriptItem, { type: "tool" }> = {
      id: `${identity.seq}:${identity.suffix}:tool-result`,
      type: "tool",
      turnId: identity.turnId,
      seq: identity.seq,
      toolCallId: message.tool_call_id ?? `${identity.seq}:${identity.suffix}:unknown`,
      toolName: message.name ?? "tool",
      result,
      ...(resultImages ? { resultImages } : {}),
      ok: true,
    };
    items.push(item);
    toolItems.set(item.toolCallId, item);
  }
}

function tailTranscript(items: TranscriptItem[], tailTurns: number | undefined): TranscriptItem[] {
  if (tailTurns === undefined) {
    return items;
  }
  return tailTranscriptByInitialTurns(items, tailTurns);
}

export function buildTranscript(
  replay: PreparedSessionReplay,
  options: BuildTranscriptOptions = {},
): TranscriptItem[] {
  // Tool calls and results are folded into one display item, but their source events remain
  // untouched. Compaction replacementHistory is deliberately ignored: it is model context, not
  // user-visible conversation history.
  const items: TranscriptItem[] = [];
  const pendingTools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  const toolItems = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  const observations = new Map<string, ToolObservationRecordedEvent>();
  const turnStatuses = new Map<string, "completed" | "interrupted" | "error">();

  for (const event of replay.events) {
    if (
      "turnId" in event &&
      typeof event.turnId === "string" &&
      replay.withdrawnTurnIds.has(event.turnId)
    )
      continue;
    if (event.type === "turn_completed") turnStatuses.set(event.turnId, event.status);
    if (event.type === "legacy_snapshot") {
      let legacyTurn = 0;
      event.messages.forEach((message, index) => {
        if (message.role === "user" && !isCompactionBridgeMessage(message)) {
          legacyTurn += 1;
        }
        appendTranscriptMessage(items, pendingTools, toolItems, message, {
          seq: event.seq,
          turnId: `legacy:${event.seq}:${legacyTurn}`,
          suffix: `legacy:${index}`,
          legacy: true,
        });
      });
      continue;
    }
    if (event.type === "message_recorded") {
      if (
        event.source.kind === "agent_runtime" ||
        event.source.kind === "recovery" ||
        event.source.kind === "schedule"
      ) {
        continue;
      }
      appendTranscriptMessage(
        items,
        pendingTools,
        toolItems,
        event.message,
        { seq: event.seq, turnId: event.turnId, suffix: "event", legacy: false },
        event.source.kind === "user_input" ? event.source.inputKind : undefined,
      );
      continue;
    }
    if (event.type === "tool_observation_recorded") {
      observations.set(event.toolCallId, event);
      continue;
    }
    if (event.type === "user_input_recorded") {
      const content = projectFrozenUserInputPlainText(event.input);
      if (content) {
        const images = transcriptImages(event.runtimeMessage);
        const display = projectFrozenUserInputDisplay(event.input);
        items.push({
          id: `${event.seq}:event:user`,
          type: "user",
          turnId: event.turnId,
          seq: event.seq,
          content,
          inputKind: event.inputKind,
          // Legacy migrations compare projections exactly and have no paste/reference nodes.
          ...(event.input.kind === "resolved"
            ? { promptSummary: projectFrozenUserInputSummary(event.input) }
            : {}),
          ...(display.attachments.length > 0 ? { attachments: [...display.attachments] } : {}),
          ...(images ? { images } : {}),
        });
      }
      continue;
    }
    if (event.type === "context_compacted" && options.includeCompactionBoundaries) {
      items.push({
        id: `${event.seq}:compaction`,
        type: "system",
        seq: event.seq,
        ...(event.activeTurnId ? { turnId: event.activeTurnId } : {}),
        kind: "compaction",
        content: `Context compacted (${event.trigger}).`,
      });
      continue;
    }
    if (event.type === "turn_completed" && event.status !== "completed") {
      for (const tool of pendingTools.values()) {
        if (tool.turnId === event.turnId && tool.result === undefined) {
          tool.result = "[Tool execution outcome is unknown]";
          tool.ok = false;
          pendingTools.delete(tool.toolCallId);
        }
      }
      items.push({
        id: `${event.seq}:${event.status}`,
        type: "system",
        turnId: event.turnId,
        seq: event.seq,
        kind: event.status,
        content:
          event.status === "interrupted"
            ? "Turn interrupted."
            : "Turn ended with an internal error.",
      });
    }
  }

  // Observation events are written before canonical tool results. Merge them last so a failed
  // execution stays failed instead of being mistaken for success merely because an error result
  // message exists, and so forward-reordered records still recover their presentation metadata.
  for (const [toolCallId, observation] of observations) {
    const tool = toolItems.get(toolCallId);
    if (!tool) continue;
    tool.summary = observation.summary;
    tool.arguments ??= observation.args;
    tool.detail = observation.detail;
    tool.approval = observation.approval;
    tool.ok = observation.ok;
  }

  for (const item of items) {
    if (item.type === "user" && item.inputKind === "initial") {
      item.turnStatus = turnStatuses.get(item.turnId) ?? "interrupted";
    }
  }
  return tailTranscript(items, options.tailTurns);
}

/** Build the display projection for a V1 record without guessing durable turn/round boundaries. */
export function buildLegacyTranscript(
  messages: readonly Message[],
  options: Pick<BuildTranscriptOptions, "tailTurns"> = {},
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const pendingTools = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  const toolItems = new Map<string, Extract<TranscriptItem, { type: "tool" }>>();
  let legacyTurn = 0;
  messages.forEach((message, index) => {
    if (isCompactionBridgeMessage(message)) {
      items.push({
        id: `legacy:${index}:compaction`,
        type: "system",
        seq: index + 1,
        kind: "compaction",
        content: "Context was compacted in a previous run.",
      });
      return;
    }
    if (message.role === "user") {
      legacyTurn += 1;
    }
    appendTranscriptMessage(items, pendingTools, toolItems, message, {
      seq: index + 1,
      turnId: `legacy:0:${legacyTurn}`,
      suffix: `legacy:${index}`,
      legacy: true,
    });
  });
  return tailTranscript(items, options.tailTurns);
}

/** Maintenance calls may be more recent than the last user turn. Never infer either from totals. */
export function buildRecentUsage(replay: PreparedSessionReplay): RecentUsage | undefined {
  const recent: RecentUsage = {};
  let turnId: string | undefined;
  for (let i = replay.events.length - 1; i >= 0; i--) {
    const event = replay.events[i];
    if (event?.type !== "model_call_completed" || !event.usage) continue;
    const call = { ...event.usage, costs: event.costs ?? {}, callCount: 1 };
    recent.last ??= call;
    if (!event.turnId) continue;
    turnId ??= event.turnId;
    if (event.turnId === turnId) recent.turn = addCall(recent.turn, call);
  }
  return recent.last ? recent : undefined;
}

export function buildLatestBudget(replay: PreparedSessionReplay): SessionBudgetData | undefined {
  let budget: SessionBudgetData | undefined;
  for (const event of replay.events) {
    if (event.type === "legacy_snapshot") {
      budget = event.legacyMeta.budget;
    } else if (event.type === "budget_updated") {
      budget = event.budget;
    } else if (event.type === "session_state" && event.budget !== undefined) {
      budget = event.budget;
    }
  }
  return budget;
}

/**
 * Associate the latest persisted provider prompt count with the exact active-context prefix used
 * by that model call. Compaction invalidates older associations, and a model message newer than the
 * latest budget means the process stopped before its usage snapshot became durable.
 */
export function buildContextTokenAnchor(
  replay: PreparedSessionReplay,
): SessionContextTokenAnchor | undefined {
  let activeMessageCount = 0;
  let currentModel: { modelId: string; provider?: string } | undefined;
  let latestModel:
    | { seq: number; messageCount: number; modelId: string; provider?: string }
    | undefined;
  let latestBudget: { seq: number; budget: SessionBudgetData } | undefined;

  for (const event of replay.events) {
    switch (event.type) {
      case "run_segment_started":
        currentModel = {
          modelId: event.modelId,
          ...(event.provider ? { provider: event.provider } : {}),
        };
        break;
      case "legacy_snapshot":
        activeMessageCount = event.messages.length;
        latestModel = undefined;
        break;
      case "user_input_recorded":
        activeMessageCount += 1;
        break;
      case "message_recorded":
        if (event.source.kind === "model" && currentModel) {
          latestModel = {
            seq: event.seq,
            messageCount: activeMessageCount,
            ...currentModel,
          };
        }
        activeMessageCount += 1;
        break;
      case "context_compacted":
        activeMessageCount = event.replacementHistory.length;
        latestModel = undefined;
        break;
      case "budget_updated":
        latestBudget = { seq: event.seq, budget: event.budget };
        break;
      default:
        break;
    }
  }

  if (
    !latestModel ||
    !latestBudget ||
    latestBudget.seq <= latestModel.seq ||
    latestBudget.budget.lastContextTokens <= 0
  ) {
    return undefined;
  }
  return {
    promptTokens: latestBudget.budget.lastContextTokens,
    messageCount: latestModel.messageCount,
    modelId: latestModel.modelId,
    ...(latestModel.provider ? { provider: latestModel.provider } : {}),
  };
}
