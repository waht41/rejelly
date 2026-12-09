import { randomBytes } from "node:crypto";
import { isAbortError, isModelCallError, type Message } from "@rejelly/core";
import { createAuthorizedMcpBindingFactory } from "../../domains/mcp/management/chatAuthorization";
import type { McpSessionControl } from "../../domains/mcp/management/sessionControl";
import { memoryIdSchema } from "../../domains/memory/model/memorySchema";
import type { SessionMemoryRuntime } from "../../domains/memory/runtime/sessionMemoryRuntime";
import { renderScheduledWakeupXml } from "../../domains/schedule/model";
import type { SessionRecorder } from "../../domains/session/recorder/sessionRecorder";
import {
  commitResolvedUserInput,
  materializeFrozenUserInputMessage,
} from "../../domains/session/repository/userInputRepository";
import type { SkillRuntimeSnapshot } from "../../domains/skills/agent/skillRuntime";
import type {
  ConversationAgentProps,
  TurnProgressEvent,
} from "../../features/unified/conversationRun";
import { UnifiedAgent } from "../../features/unified/UnifiedAgent";
import type { EvilJellyBindings } from "../../shared/host/bindings";
import { releasePromptResources } from "../../shared/host/promptResourceLifecycle";
import type { ScheduledWakeupEvent } from "../../shared/host/routerEvent";
import { modelFailureYielded } from "../../shared/model/modelFailureProgress";
import {
  type FrozenUserInputV1,
  frozenUserInputMcpServerIds,
  projectFrozenUserInputDisplay,
  projectFrozenUserInputSummary,
  type ResolvedUserInputV1,
} from "../../shared/model/prompt/frozenUserInput";
import type { PromptInput } from "../../shared/model/prompt/promptInput";
import { formatUserInputDisplay } from "../conversation-display/history/userInputDisplay";
import { materializeSkillAwareUserInput } from "../message-composer/message-materialization/skillAwareUserMessage";
import { memoryReferenceName } from "../message-composer/suggestions/semantic-reference/referenceNaming";
import { drainSteers } from "../submission-dispatch/steerQueue";
import type { ConversationSession } from "./conversationSession";
import {
  continuationPromptForHistory,
  type TurnExecutionResult,
  type TurnRecoveryStage,
  type TurnRecoveryState,
  type TurnToolActivity,
} from "./turnRecovery";

export type ResolveMcpUserInput = (serverId: string) => {
  status: "selected" | "unavailable" | "disabled" | "untrusted";
  configFingerprint?: string;
};

export interface ConversationTurnRuntime {
  host: EvilJellyBindings;
  session: ConversationSession;
  sessionRecorder?: SessionRecorder;
  sessionId?: string;
  sessionBlobRoot?: string;
  skillSnapshot?: SkillRuntimeSnapshot;
  memoryRuntime?: SessionMemoryRuntime;
  resolveMcpUserInput?: ResolveMcpUserInput;
  mcpBindingFactory?: ConversationAgentProps["mcpBindingFactory"];
  mcpSessionControl?: McpSessionControl;
  runInterruptibleOperation: <T>(
    name: string,
    operation: (signal: AbortSignal) => Promise<T>,
  ) => Promise<T>;
}

function createTurnId(): string {
  return randomBytes(12).toString("base64url");
}

function formatPersistenceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function materializePromptInput(
  runtime: ConversationTurnRuntime,
  input: PromptInput,
): Promise<ResolvedUserInputV1> {
  return materializeSkillAwareUserInput(input, runtime.skillSnapshot, {
    mcpResolution: (serverId) => ({
      ...(runtime.resolveMcpUserInput?.(serverId) ?? { status: "unavailable" as const }),
      referenceName: serverId,
    }),
    memoryResolution: async (memoryId) => {
      if (!runtime.memoryRuntime || !memoryIdSchema.safeParse(memoryId).success) {
        return { status: "unavailable" };
      }
      try {
        const result = await runtime.memoryRuntime.service.list({
          scope: "all",
          ids: [memoryId],
          view: "detail",
        });
        const entry = result.entries[0];
        return entry
          ? {
              status: "resolved",
              scope: entry.scope,
              revision: entry.revision,
              title: entry.title,
              summary: entry.summary,
              detail: entry.detail,
              referenceName: memoryReferenceName(
                { memoryId: entry.id },
                runtime.memoryRuntime.epoch.entries,
              ),
            }
          : { status: "unavailable" };
      } catch {
        return { status: "unavailable" };
      }
    },
  });
}

async function commitUserInput(
  runtime: ConversationTurnRuntime,
  turnId: string,
  inputKind: "initial" | "steer",
  resolved: ResolvedUserInputV1,
): Promise<{ readonly frozen: FrozenUserInputV1; readonly message: Message }> {
  const frozen = runtime.sessionRecorder
    ? await runtime.sessionRecorder.recordUserInput(turnId, inputKind, resolved)
    : await commitResolvedUserInput(resolved, {
        blobRoot: runtime.sessionBlobRoot,
        imageOrdinalStart: runtime.session.nextImageOrdinal(),
      });
  const nextImageOrdinal = runtime.sessionRecorder
    ? runtime.sessionRecorder.nextImageOrdinal
    : runtime.session.nextImageOrdinal() +
      (frozen.kind === "resolved"
        ? frozen.nodes.filter((node) => node.kind === "image").length
        : 0);
  runtime.session.setNextImageOrdinal(nextImageOrdinal);
  // Publish the retractable input only after preparation succeeds: no fallible await may
  // strand its display between the initial transcript update and the execution lifecycle.
  const message = await materializeFrozenUserInputMessage(frozen, {
    blobRoot: runtime.sessionBlobRoot,
  });
  const display = projectFrozenUserInputDisplay(frozen);
  if (inputKind === "initial") {
    runtime.host.onTranscriptTurn?.({
      turnId,
      status: "running",
      prompt: formatUserInputDisplay(display),
      promptSummary: projectFrozenUserInputSummary(frozen),
    });
  }
  runtime.host.logUserMessage(
    formatUserInputDisplay(display),
    inputKind === "initial"
      ? { summary: projectFrozenUserInputSummary(frozen), attachments: display.attachments }
      : undefined,
  );
  return { frozen, message };
}

function formatScheduledWakeupNotice(event: ScheduledWakeupEvent, deliveredAtMs: number): string {
  const parts: string[] = [];
  const firedAtMs = event.firedAtMs ?? Date.parse(event.firedAtIso);
  const delayedSeconds = Number.isFinite(firedAtMs)
    ? Math.floor((deliveredAtMs - firedAtMs) / 1000)
    : 0;
  if (delayedSeconds >= 1) {
    parts.push(`delayed ${delayedSeconds}s`);
  }
  if (event.coalescedCount && event.coalescedCount > 1) {
    parts.push(`${event.coalescedCount} runs coalesced`);
  }
  if (event.final) {
    parts.push("final run");
  } else if (event.nextRunAtIso) {
    parts.push(`next: ${event.nextRunAtIso}`);
  }
  const suffix = parts.length > 0 ? `, ${parts.join(", ")}` : "";
  return `\n[Schedule] Wakeup ${event.scheduleId} — ${event.label} (run ${event.runNumber}/${event.maxRuns}${suffix})\n`;
}

async function prepareScheduledWakeupMessage(
  runtime: ConversationTurnRuntime,
  turnId: string,
  event: ScheduledWakeupEvent,
): Promise<Message> {
  const deliveredAtMs = Date.now();
  const wakeupMessage: Message = {
    role: "user",
    content: renderScheduledWakeupXml(event, { deliveredAtMs }),
  };
  runtime.host.logSystemEvent(formatScheduledWakeupNotice(event, deliveredAtMs));
  await runtime.sessionRecorder?.recordMessage(
    turnId,
    {
      kind: "schedule",
      scheduleId: event.scheduleId,
      label: event.label,
      runNumber: event.runNumber,
      maxRuns: event.maxRuns,
    },
    wakeupMessage,
  );
  return wakeupMessage;
}

async function drainAndPrepareMidTurnMessages(
  runtime: ConversationTurnRuntime,
  turnId: string,
  turnMcpSelection: Set<string>,
  step: number,
  onInputCommitted: () => void,
): Promise<Message[]> {
  const messages: Message[] = [];
  const inputs = drainSteers();
  try {
    for (const input of inputs) {
      const resolved = await materializePromptInput(runtime, input).finally(() =>
        releasePromptResources(input).catch((error) =>
          runtime.host.logSystemEvent(
            `Prompt resource cleanup failed: ${formatPersistenceError(error)}\n`,
          ),
        ),
      );
      const committed = await commitUserInput(runtime, turnId, "steer", resolved);
      onInputCommitted();
      for (const serverId of frozenUserInputMcpServerIds(committed.frozen)) {
        turnMcpSelection.add(serverId);
      }
      messages.push(committed.message);
    }
  } catch (error) {
    await Promise.all(inputs.map((input) => releasePromptResources(input).catch(() => undefined)));
    throw error;
  }

  // Only inject queued scheduled wakeups after at least one tool round (step > 0) so an
  // initial user submission keeps strict priority and empty-abort withdrawal stays intact.
  if (step > 0) {
    const wakeups = runtime.host.drainPendingWakeups?.() ?? [];
    for (const event of wakeups) {
      const wakeupMessage = await prepareScheduledWakeupMessage(runtime, turnId, event);
      onInputCommitted();
      messages.push(wakeupMessage);
    }
  }
  return messages;
}

async function closeTurnAfterFailure(
  runtime: ConversationTurnRuntime,
  turnId: string,
  status: "interrupted" | "error",
): Promise<void> {
  await runtime.sessionRecorder
    ?.completeTurn(turnId, status, runtime.session.currentBudget())
    .catch((error) =>
      runtime.host.logSystemEvent(
        `\nSession turn close failed: ${formatPersistenceError(error)}\n`,
      ),
    );
}

interface CommittedConversationTurn {
  turnId: string;
  userMessage: Message;
  mcpServerIds: readonly string[];
  retryHistory?: Message[];
  withdrawOnEmptyAbort?: true;
}

function createTurnMcpBindingFactory(
  runtime: ConversationTurnRuntime,
  turnMcpSelection: Set<string>,
): ConversationAgentProps["mcpBindingFactory"] {
  if (!runtime.mcpBindingFactory) return undefined;
  const selectedServerIds = () =>
    [...new Set([...runtime.session.mcpState().selectedServerIds, ...turnMcpSelection])].sort();
  return createAuthorizedMcpBindingFactory({
    bindingFactory: runtime.mcpBindingFactory,
    control: runtime.mcpSessionControl,
    confirmTool: runtime.host.confirmTool,
    state: {
      get: runtime.session.mcpState,
      commitSelection: async (next) => {
        await runtime.sessionRecorder?.recordMcpSelection(next.selectedServerIds, "tool");
        runtime.session.setMcpState(next);
      },
      commitToolGrants: async (next) => {
        await runtime.sessionRecorder?.recordMcpToolGrants(next.toolGrants, "tool");
        runtime.session.setMcpState(next);
      },
    },
    effectiveSelectedServerIds: selectedServerIds,
  });
}

function recoveryState(
  input: CommittedConversationTurn,
  fields: Pick<TurnRecoveryState, "status" | "reason" | "strategy" | "message" | "toolActivity"> &
    Pick<Partial<TurnRecoveryState>, "retryHistory" | "mcpServerIds">,
): TurnRecoveryState {
  return {
    stage: "agent",
    turnId: input.turnId,
    userMessage: input.userMessage,
    mcpServerIds: input.mcpServerIds,
    ...fields,
  };
}

async function runCommittedConversationTurn(
  runtime: ConversationTurnRuntime,
  input: CommittedConversationTurn,
): Promise<TurnExecutionResult> {
  let transcriptStatus: "completed" | "interrupted" | "error" = "error";
  let transcriptAnswer: string | undefined;
  runtime.host.onTranscriptTurn?.({ turnId: input.turnId, status: "running" });
  let turnClosureAttempted = false;
  let modelOutputReceived = false;
  let retryHistory: Message[] | undefined;
  let failureHistory: Message[] | undefined;
  let toolActivity: TurnToolActivity = "none";
  let inputProgressReported = false;
  const reportInputProgress = (): void => {
    if (!input.withdrawOnEmptyAbort || inputProgressReported) return;
    inputProgressReported = true;
    runtime.host.onTranscriptTurn?.({
      turnId: input.turnId,
      status: "running",
      hasProgress: true,
    });
  };
  const observeProgress = (event: TurnProgressEvent): void => {
    switch (event) {
      case "assistant_output_started":
      case "model_output":
        modelOutputReceived = true;
        break;
      case "tool_requested":
        toolActivity = "requested";
        break;
      case "tool_execution_started":
        toolActivity = "running";
        break;
      case "tool_result_committed":
        toolActivity = "completed";
        break;
    }
    reportInputProgress();
  };
  const historyBefore = runtime.session.history;
  let inputWithdrawn = false;
  let additionalInputCommitted = false;
  const withdrawInput = async (): Promise<boolean> => {
    // Only a fresh submission can be retracted. An empty /continue or retry must never
    // erase a task that already had committed work in an earlier execution.
    if (
      !input.withdrawOnEmptyAbort ||
      modelOutputReceived ||
      toolActivity !== "none" ||
      additionalInputCommitted
    )
      return false;
    turnClosureAttempted = true;
    await runtime.sessionRecorder?.completeTurn(
      input.turnId,
      "withdrawn",
      runtime.session.currentBudget(),
    );
    runtime.session.replaceHistory(historyBefore);
    transcriptStatus = "interrupted";
    inputWithdrawn = true;
    runtime.host.logSystemEvent(
      "Input withdrawn: cancelled before any assistant or tool progress.\n",
    );
    return true;
  };
  const turnMcpSelection = new Set(input.mcpServerIds);
  try {
    const result = await runtime.runInterruptibleOperation("conversation_turn", (operationSignal) =>
      UnifiedAgent({
        message: input.userMessage,
        history: runtime.session.history,
        pendingUserMessages: ({ step }) =>
          drainAndPrepareMidTurnMessages(runtime, input.turnId, turnMcpSelection, step, () => {
            additionalInputCommitted = true;
            reportInputProgress();
          }),
        sessionBlobRoot: runtime.sessionBlobRoot,
        sessionRecorder: runtime.sessionRecorder,
        sessionId: runtime.sessionId,
        turnId: input.turnId,
        mcpBindingFactory: createTurnMcpBindingFactory(runtime, turnMcpSelection),
        initialTokenAnchor: runtime.session.contextTokenAnchor(),
        operationSignal,
        onTurnProgress: observeProgress,
        retryHistory: input.retryHistory,
        onModelRetryCheckpoint: (history) => {
          retryHistory = history;
        },
        onModelFailureHistory: (history) => {
          failureHistory = history;
        },
      }),
    );

    if (
      result.interrupted &&
      !result.compactHistory &&
      !result.delta?.length &&
      (await withdrawInput())
    ) {
      return { status: "withdrawn" };
    }

    if (result.compactHistory) {
      runtime.session.replaceHistory(result.compactHistory);
      runtime.session.clearContextTokenAnchor();
    } else if (input.retryHistory || result.interrupted) {
      // The interruption reply is UI status, not model output. An empty interrupted
      // delta must leave a resumed request unchanged, even without a session recorder.
      runtime.session.replaceHistory([
        ...(input.retryHistory ?? [...runtime.session.history, input.userMessage]),
        ...(result.delta?.length
          ? result.delta
          : result.interrupted
            ? []
            : [{ role: "assistant" as const, content: result.reply }]),
      ]);
      runtime.session.clearContextTokenAnchor();
    } else {
      runtime.session.appendTurn(input.userMessage, result.reply, result.delta);
    }

    if (runtime.sessionRecorder) {
      if (!result.interrupted && (!result.delta || result.delta.length === 0) && result.reply) {
        await runtime.sessionRecorder.recordMessage(
          input.turnId,
          { kind: "agent_runtime" },
          { role: "assistant", content: result.reply },
        );
      }
      turnClosureAttempted = true;
      await runtime.sessionRecorder.completeTurn(
        input.turnId,
        result.interrupted ? "interrupted" : "completed",
        runtime.session.currentBudget(),
      );
    }
    transcriptStatus = result.interrupted ? "interrupted" : "completed";
    transcriptAnswer = result.reply;
    runtime.host.logAssistantMessage(result.reply);
    if (result.interrupted) {
      return {
        status: "interrupted",
        recovery: recoveryState(input, {
          status: "interrupted",
          reason: "user_abort",
          strategy: "resume_with_context",
          message: "Task was interrupted before completion.",
          toolActivity,
        }),
      };
    }
    return { status: "completed" };
  } catch (error) {
    if (isAbortError(error)) {
      if (await withdrawInput()) return { status: "withdrawn" };
      transcriptStatus = "interrupted";
      if (runtime.sessionRecorder && !turnClosureAttempted) {
        await closeTurnAfterFailure(runtime, input.turnId, "interrupted");
      }
      runtime.host.logAssistantMessage("Task has been interrupted by user.");
      return {
        status: "interrupted",
        recovery: recoveryState(input, {
          status: "interrupted",
          reason: "user_abort",
          strategy: "resume_with_context",
          message: "Task was interrupted before completion.",
          toolActivity,
        }),
      };
    }

    if (!isModelCallError(error)) {
      if (runtime.sessionRecorder && !turnClosureAttempted) {
        await closeTurnAfterFailure(runtime, input.turnId, "error");
      }
      throw error;
    }

    // The failed dispatch's input is the latest committed context, possibly after automatic
    // compaction. Preserve it on every model-error exit; partial streamed output is not included.
    if (failureHistory) {
      runtime.session.replaceHistory(failureHistory);
      runtime.session.clearContextTokenAnchor();
    }

    switch (error.code) {
      case "connection_error":
      case "timeout":
      case "server_error":
      case "rate_limit": {
        const yielded = modelFailureYielded(error);
        if (
          yielded === false &&
          (retryHistory || (!modelOutputReceived && toolActivity === "none"))
        ) {
          return {
            status: "recoverable",
            recovery: recoveryState(input, {
              status: "failed",
              reason: "transient_model_failure",
              strategy: "retry_same_turn",
              message: error.message,
              toolActivity,
              mcpServerIds: [...turnMcpSelection],
              ...(retryHistory ? { retryHistory } : {}),
            }),
          };
        }
        if (runtime.sessionRecorder && !turnClosureAttempted) {
          await closeTurnAfterFailure(runtime, input.turnId, "error");
        }
        return {
          status: "recoverable",
          recovery: recoveryState(input, {
            status: "failed",
            reason: "transient_model_failure",
            strategy: "resume_with_context",
            message: error.message,
            toolActivity,
          }),
        };
      }
      case "context_length":
        if (runtime.sessionRecorder && !turnClosureAttempted) {
          await closeTurnAfterFailure(runtime, input.turnId, "error");
        }
        return {
          status: "blocked",
          message: error.message,
          suggestedCommand: "/compress",
        };
      case "auth_error":
        if (runtime.sessionRecorder && !turnClosureAttempted) {
          await closeTurnAfterFailure(runtime, input.turnId, "error");
        }
        return {
          status: "blocked",
          message: error.message,
          suggestedAction:
            "Fix the model credentials or endpoint configuration, then restart Evil.",
        };
      case "unknown":
        // Automatic retry eligibility belongs to the model middleware. Explicit /continue can
        // still retry an unclassified failure at a safe, pre-output dispatch checkpoint.
        if (
          modelFailureYielded(error) === false &&
          (retryHistory || (!modelOutputReceived && toolActivity === "none"))
        ) {
          return {
            status: "recoverable",
            recovery: recoveryState(input, {
              status: "failed",
              reason: "unknown_model_failure",
              strategy: "retry_same_turn",
              message: error.message,
              toolActivity,
              mcpServerIds: [...turnMcpSelection],
              ...(retryHistory ? { retryHistory } : {}),
            }),
          };
        }
        // Unclassified model errors end this turn, not the interactive session.
        if (runtime.sessionRecorder && !turnClosureAttempted) {
          await closeTurnAfterFailure(runtime, input.turnId, "error");
        }
        return {
          status: "recoverable",
          recovery: recoveryState(input, {
            status: "failed",
            reason: "unknown_model_failure",
            strategy: "resume_with_context",
            message: error.message,
            toolActivity,
            mcpServerIds: [...turnMcpSelection],
          }),
        };
    }
    throw error;
  } finally {
    runtime.host.onTranscriptTurn?.({
      turnId: input.turnId,
      status: transcriptStatus,
      ...(transcriptAnswer === undefined ? {} : { answer: transcriptAnswer }),
      ...(inputWithdrawn ? { withdrawn: true } : {}),
    });
  }
}

/** Execute one submitted prompt from durable input commit through turn closure. */
export async function executeConversationTurn(
  runtime: ConversationTurnRuntime,
  promptInput: PromptInput,
): Promise<TurnExecutionResult> {
  let recoveryStage: TurnRecoveryStage = "preparation";
  // Keep the original semantic draft and its owned images alive until the outcome is known.
  // A successful withdrawal transfers them back to the host instead of returning dead paths.
  let inputReturned = false;
  const restoreWithdrawnInput = (): void => {
    if (!runtime.host.restoreWithdrawnInput) return;
    runtime.host.restoreWithdrawnInput(promptInput);
    inputReturned = true;
  };
  try {
    const resolved = await materializePromptInput(runtime, promptInput);
    const turnId = createTurnId();
    runtime.host.onTurnStart?.();
    const committed = await commitUserInput(runtime, turnId, "initial", resolved);
    recoveryStage = "agent";
    runtime.host.onInputPreparationEnd?.();
    const result = await runCommittedConversationTurn(runtime, {
      turnId,
      userMessage: committed.message,
      mcpServerIds: frozenUserInputMcpServerIds(committed.frozen),
      withdrawOnEmptyAbort: true,
    });
    if (result.status === "withdrawn") restoreWithdrawnInput();
    return result;
  } catch (error) {
    if (recoveryStage === "preparation") runtime.host.onInputPreparationEnd?.();
    if (recoveryStage === "agent" || !isAbortError(error)) throw error;
    runtime.host.logSystemEvent("Input withdrawn before submission completed.\n");
    restoreWithdrawnInput();
    return { status: "withdrawn" };
  } finally {
    if (!inputReturned) {
      await releasePromptResources(promptInput).catch((error) =>
        runtime.host.logSystemEvent(
          `Prompt resource cleanup failed: ${formatPersistenceError(error)}\n`,
        ),
      );
    }
  }
}

/** Execute one host-triggered scheduled wakeup turn without creating a synthetic user_input draft. */
export async function executeScheduledTurn(
  runtime: ConversationTurnRuntime,
  event: ScheduledWakeupEvent,
): Promise<TurnExecutionResult> {
  const turnId = createTurnId();
  runtime.host.onTurnStart?.();
  const wakeupMessage = await prepareScheduledWakeupMessage(runtime, turnId, event);
  return runCommittedConversationTurn(runtime, {
    turnId,
    userMessage: wakeupMessage,
    mcpServerIds: [],
  });
}

/** Retry a pre-output transient model failure from its context without another user input or Turn. */
export async function retryConversationTurn(
  runtime: ConversationTurnRuntime,
  recovery: TurnRecoveryState,
): Promise<TurnExecutionResult> {
  if (recovery.strategy !== "retry_same_turn" || !recovery.turnId) {
    throw new Error("Conversation recovery is not eligible for same-Turn retry");
  }
  runtime.host.logSystemEvent("Retrying the previous model request…\n");
  return runCommittedConversationTurn(runtime, {
    turnId: recovery.turnId,
    userMessage: recovery.userMessage,
    mcpServerIds: recovery.mcpServerIds,
    retryHistory: recovery.retryHistory,
  });
}

/** Resume an interrupted task without inventing another user input or user turn. */
export async function resumeConversationTurn(
  runtime: ConversationTurnRuntime,
  recovery: TurnRecoveryState,
): Promise<TurnExecutionResult> {
  const turnId = recovery.turnId ?? createTurnId();
  const prompt = continuationPromptForHistory(runtime.session.history);
  if (prompt) {
    // Keep recovery at the history tail instead of rewriting cacheable system instructions.
    const continuation: Message = { role: "user", content: prompt };
    await runtime.sessionRecorder?.recordMessage(turnId, { kind: "recovery" }, continuation);
    runtime.session.replaceHistory([...runtime.session.history, continuation]);
    runtime.session.clearContextTokenAnchor();
  }
  runtime.host.onTurnStart?.();
  runtime.host.logSystemEvent("Continuing the previous task…\n");
  return runCommittedConversationTurn(runtime, {
    turnId,
    userMessage: recovery.userMessage,
    mcpServerIds: recovery.mcpServerIds,
    retryHistory: runtime.session.history,
  });
}

/** Close a pending same-Turn retry when the operator chooses another action. */
export async function abandonPendingConversationTurn(
  runtime: ConversationTurnRuntime,
  recovery: TurnRecoveryState | undefined,
): Promise<void> {
  if (recovery?.strategy !== "retry_same_turn" || !recovery.turnId) return;
  if (recovery.retryHistory) {
    runtime.session.replaceHistory(recovery.retryHistory);
    runtime.session.clearContextTokenAnchor();
  }
  await closeTurnAfterFailure(runtime, recovery.turnId, "error");
}
