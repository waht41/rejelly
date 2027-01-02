import type { JsonSchema, Message, ToolDefinition } from "@rejelly/core";
import { isAbortError, isModelCallError, ToolLoopExceededError } from "@rejelly/core";
import {
  executeTools,
  executeValidatedLoopTurn,
  type LoopTurnResult,
  type OutputParser,
  type PromptContext,
} from "@rejelly/core/policy";
import {
  estimateMessagesTokens,
  estimateMessagesTokensFromAnchor,
} from "../../../shared/model/budget/tokenEstimate";
import { appendMessageContentSuffix } from "../../../shared/model/message/content";
import { modelFailureYielded } from "../../../shared/model/modelFailureProgress";
import type { SessionMessageSink } from "../../../shared/session/recorderPort";
import {
  copyMessageToolOutcome,
  type ToolOutcomeCollector,
} from "../../../shared/tool-observation/messageOutcome";
import type { TurnProgressEvent } from "../conversationRun";
import {
  DEFAULT_COMPACTION_MAX_ROUNDS,
  DEFAULT_WARN_RATIO,
  type PromptChatCompactionConfig,
  type PromptTokenAnchor,
  type PromptTokenUsageReader,
  runContextCompaction,
  withoutEquippedPrefix,
} from "./compaction";
import { sanitizeInterruptedDelta } from "./interruptedDelta";
import type {
  PromptChatResilientResult,
  ResilientChatAbortResult,
  ResilientChatPolicyResult,
} from "./promptChatResilient";

export interface ToolCallLoopPolicySnapshot {
  jsonSchema?: JsonSchema;
  parser?: OutputParser;
  pendingUserMessages?: (context: { step: number }) => Message[] | Promise<Message[]>;
  toolsForDispatch?: (
    baseTools: readonly ToolDefinition[],
  ) => readonly ToolDefinition[] | Promise<readonly ToolDefinition[]>;
  compaction?: PromptChatCompactionConfig;
  initialTokenAnchor?: PromptTokenAnchor;
  promptTokenUsage?: PromptTokenUsageReader;
  sessionRecorder?: SessionMessageSink;
  toolOutcomes?: ToolOutcomeCollector;
  turnId?: string;
  onTurnProgress?: (event: TurnProgressEvent) => void;
  onModelRetryCheckpoint?: (history: Message[]) => void;
  onModelFailureHistory?: (history: Message[]) => void;
  signal?: AbortSignal;
}

class CompactionController {
  #baseMessages: Message[];
  #compacted = false;
  #rounds = 0;
  #tokenAnchor: PromptTokenAnchor | undefined;

  constructor(
    private readonly ctx: PromptContext,
    private readonly config: PromptChatCompactionConfig | undefined,
    baseMessages: Message[],
    initialTokenAnchor?: PromptTokenAnchor,
    private readonly recorder?: SessionMessageSink,
    private readonly turnId?: string,
    private readonly signal?: AbortSignal,
  ) {
    this.#baseMessages = baseMessages;
    this.#tokenAnchor = initialTokenAnchor;
  }

  messages(deltaMessages: Message[]): Message[] {
    return [...this.#baseMessages, ...deltaMessages];
  }

  compactedHistory(deltaMessages: Message[]): Message[] | undefined {
    if (!this.#compacted) {
      return undefined;
    }
    return withoutEquippedPrefix(this.messages(deltaMessages));
  }

  occupancy(deltaMessages: Message[]): number {
    const messages = this.messages(deltaMessages);
    return this.#tokenAnchor
      ? estimateMessagesTokensFromAnchor(messages, this.#tokenAnchor)
      : estimateMessagesTokens(messages);
  }

  publishContext(messages: Message[], tools?: readonly ToolDefinition[]): void {
    this.config?.onContext?.({ messages, tools, anchor: this.#tokenAnchor });
  }

  observePromptUsage(messages: Message[], promptTokens: number): void {
    if (promptTokens <= 0) {
      return;
    }
    this.#tokenAnchor = { promptTokens, messages };
  }

  async maybeCompact(deltaMessages: Message[]): Promise<void> {
    const compaction = this.config;
    if (!compaction || this.#rounds >= (compaction.maxRounds ?? DEFAULT_COMPACTION_MAX_ROUNDS)) {
      return;
    }

    // #baseMessages includes the system prompt (seeded by the policy pre-compaction, re-injected by
    // runContextCompaction after), so this is the full occupancy - no separate system term to add.
    const working = this.messages(deltaMessages);
    const beforeTokens = this.occupancy(deltaMessages);
    if (beforeTokens < compaction.thresholdTokens || deltaMessages.length <= 2) {
      return;
    }

    const startedAt = Date.now();
    const compactionResult = await runContextCompaction(this.ctx, working, compaction, this.signal);
    if (!compactionResult) {
      // Summarization produced nothing usable; stop retrying so we don't burn model turns.
      this.#rounds = compaction.maxRounds ?? DEFAULT_COMPACTION_MAX_ROUNDS;
      return;
    }

    this.#baseMessages = compactionResult.history;
    deltaMessages.length = 0;
    // The provider count described the discarded pre-compaction request. The first normal request
    // over the replacement history will establish a fresh anchor later in this same loop.
    this.#tokenAnchor = undefined;
    this.#compacted = true;
    this.#rounds += 1;
    const info = {
      round: this.#rounds,
      beforeTokens,
      afterTokens: estimateMessagesTokens(compactionResult.history),
      keptUserMessages: compactionResult.keptUserMessages,
    };
    compaction.onCompacted?.(info);
    if (this.recorder && this.turnId) {
      await this.recorder.recordCompaction({
        trigger: "auto",
        activeTurnId: this.turnId,
        replacementHistory: withoutEquippedPrefix(compactionResult.history),
        beforeMessageCount: working.length,
        beforeTokens,
        afterTokens: info.afterTokens,
        keptUserMessages: info.keptUserMessages,
        durationMs: Date.now() - startedAt,
      });
    }
  }

  maybeAppendWarnHint(deltaMessages: Message[], toolOutputs: Message[]): void {
    const compaction = this.config;
    if (!compaction?.warnHint || toolOutputs.length === 0) {
      return;
    }

    const occupancy = this.occupancy(deltaMessages);
    const warnAt = compaction.thresholdTokens * (compaction.warnRatio ?? DEFAULT_WARN_RATIO);
    if (occupancy < warnAt || occupancy >= compaction.thresholdTokens) {
      return;
    }

    const lastIndex = deltaMessages.length - 1;
    const message = deltaMessages[lastIndex];
    deltaMessages[lastIndex] = copyMessageToolOutcome(message, {
      ...message,
      content: appendMessageContentSuffix(message.content, compaction.warnHint),
    });
  }
}

function buildSuccessResult<T>(
  compaction: CompactionController,
  deltaMessages: Message[],
  data: T,
): ResilientChatPolicyResult<T> {
  const compactedHistory = compaction.compactedHistory(deltaMessages);
  return {
    aborted: false,
    data,
    delta: deltaMessages,
    ...(compactedHistory ? { compactedHistory } : {}),
  };
}

function buildAbortResult(
  compaction: CompactionController,
  sanitizedDelta: Message[],
): ResilientChatAbortResult {
  const compactedHistory = compaction.compactedHistory(sanitizedDelta);
  return {
    aborted: true,
    delta: sanitizedDelta,
    ...(compactedHistory ? { compactedHistory } : {}),
  };
}

export async function runResilientToolCallLoopPolicy<T = unknown>(
  ctx: PromptContext,
  snapshot: ToolCallLoopPolicySnapshot,
): Promise<PromptChatResilientResult<T>> {
  const maxTurnSteps = ctx.maxTurnSteps;
  const deltaMessages: Message[] = [];
  const compaction = new CompactionController(
    ctx,
    snapshot.compaction,
    ctx.messages,
    snapshot.initialTokenAnchor,
    snapshot.sessionRecorder,
    snapshot.turnId,
    snapshot.signal,
  );

  let step = 0;

  try {
    while (step < maxTurnSteps) {
      const pendingMessages = (await snapshot.pendingUserMessages?.({ step })) ?? [];
      for (const message of pendingMessages) {
        deltaMessages.push(message);
      }

      await compaction.maybeCompact(deltaMessages);

      const dispatchTools = snapshot.toolsForDispatch
        ? await snapshot.toolsForDispatch(ctx.tools)
        : ctx.tools;
      const dispatchRuntime = ctx.fork({
        messages: compaction.messages(deltaMessages),
        tools: [...dispatchTools],
      });
      compaction.publishContext(dispatchRuntime.messages, dispatchTools);
      const usageRevisionBefore = snapshot.promptTokenUsage?.read()?.revision ?? 0;
      let result: LoopTurnResult;
      try {
        result = await executeValidatedLoopTurn({
          runtime: dispatchRuntime,
          jsonSchema: snapshot.jsonSchema,
          parser: snapshot.parser,
          maxRetries: ctx.maxRetries,
          signal: snapshot.signal,
        });
      } catch (error) {
        // Only a model dispatch with no emitted output has a safe transparent retry boundary.
        // Tool execution and persistence failures must not be mistaken for model failures.
        if (isModelCallError(error)) {
          const history = withoutEquippedPrefix(dispatchRuntime.messages);
          snapshot.onModelFailureHistory?.(history);
          if (modelFailureYielded(error) === false) {
            snapshot.onModelRetryCheckpoint?.(history);
          }
        }
        throw error;
      }

      const latestUsage = snapshot.promptTokenUsage?.read();
      if (latestUsage && latestUsage.revision > usageRevisionBefore) {
        // executeValidatedLoopTurn appends the final assistant message last. Any preceding retry
        // messages were part of the final provider request and therefore belong in its anchor.
        compaction.observePromptUsage(
          [...dispatchRuntime.messages, ...result.deltaMessages.slice(0, -1)],
          latestUsage.promptTokens,
        );
      }

      if (result.deltaMessages.length > 0) snapshot.onTurnProgress?.("model_output");
      if (result.kind !== "content") snapshot.onTurnProgress?.("tool_requested");
      deltaMessages.push(...result.deltaMessages);
      if (snapshot.compaction?.onContext)
        compaction.publishContext(compaction.messages(deltaMessages));
      if (snapshot.sessionRecorder && snapshot.turnId) {
        await snapshot.sessionRecorder.recordMessages(
          snapshot.turnId,
          result.deltaMessages.map((message) => ({
            source:
              message.role === "assistant"
                ? ({ kind: "model" } as const)
                : ({ kind: "agent_runtime" } as const),
            message,
          })),
        );
      }

      if (result.kind === "content") {
        return buildSuccessResult(compaction, deltaMessages, result.data as T);
      }

      if (step >= maxTurnSteps - 1) {
        step++;
        break;
      }

      const toolRuntime = dispatchRuntime.fork({ messages: compaction.messages(deltaMessages) });
      snapshot.onTurnProgress?.("tool_execution_started");
      snapshot.toolOutcomes?.beginBatch(result.calls);
      const toolOutputs = await executeTools(result.calls, { runtime: toolRuntime });
      snapshot.toolOutcomes?.attach(toolOutputs);
      deltaMessages.push(...toolOutputs);
      if (snapshot.sessionRecorder && snapshot.turnId) {
        await snapshot.sessionRecorder.recordMessages(
          snapshot.turnId,
          toolOutputs.map((message) => ({ source: { kind: "tool" } as const, message })),
        );
      }
      snapshot.onTurnProgress?.("tool_result_committed");
      step++;

      compaction.maybeAppendWarnHint(deltaMessages, toolOutputs);
    }
  } catch (error) {
    if (isAbortError(error)) {
      ctx.span.setAttribute("aborted", true);
      return buildAbortResult(compaction, sanitizeInterruptedDelta(deltaMessages));
    }
    throw error;
  }

  throw new ToolLoopExceededError(maxTurnSteps, maxTurnSteps);
}
