/**
 * Unified coding agent: answers, inspects the workspace, edits with host approval, and can run checks
 * through tools when useful.
 */

import path from "node:path";
import {
  augmentTool,
  createAgent,
  equipBudget,
  equipInstruction,
  equipMemory,
  equipSystem,
  equipTool,
  expectResource,
  isAbortError,
  isToolLoopExceededError,
  type ToolDefinition,
} from "@rejelly/core";
import { createAgentPolicy } from "@rejelly/core/policy";
import { equipMcpCatalog } from "../../domains/mcp/agent/equipMcpCatalog";
import {
  MCP_CALL_TOOL_NAME,
  MCP_REFERENCE_TOOL_NAME,
  MCP_REQUEST_TOOL_NAME,
} from "../../domains/mcp/contracts";
import {
  createMcpGatewayToolsForDispatch,
  createUnavailableMcpDispatch,
  type McpDispatchBindingFactory,
} from "../../domains/mcp/gateway/dispatch";
import { equipMemoryKit } from "../../domains/memory/agent/memoryTools";
import {
  MEMORY_RUNTIME_PROVIDER_KEY,
  type SessionMemoryRuntime,
} from "../../domains/memory/runtime/sessionMemoryRuntime";
import { equipScheduleKit } from "../../domains/schedule/agent/scheduleTools";
import {
  SCHEDULE_RUNTIME_PROVIDER_KEY,
  type SessionScheduleRuntime,
} from "../../domains/schedule/runtime";
import { materializeMessageHistory } from "../../domains/session/repository/sessionMessageMaterializer";
import { equipSkillKit } from "../../domains/skills/agent/equipSkillKit";
import { equipWebResearchKit } from "../../domains/web/kit";
import { equipReadOnlyWorkspaceKit, equipRunCommandKit } from "../../domains/workspace/kit";
import { equipAgentScratchDir } from "../../domains/workspace/scratch";
import { buildWorkspaceRuleInstructionBlock } from "../../domains/workspace/workspaceRule";
import {
  createCreateFileTool,
  createDeleteFileTool,
  createEditFileTool,
} from "../../domains/workspace/write/WriteTools";
import { getBinding } from "../../shared/host/context";
import type { ContextUpdate } from "../../shared/host/presentationBindings";
import { recordAppliedToolDiff } from "../../shared/tool-observation/invocationContext";
import { ToolOutcomeCollector } from "../../shared/tool-observation/messageOutcome";
import { evilJellyToolLoggerMiddleware } from "../../shared/tool-observation/middleware";
import { equipToolObservationRecorder } from "../../shared/tool-observation/persistence";
import type {
  PromptTokenUsageReader,
  PromptTokenUsageSnapshot,
} from "./context-management/compaction";
import { promptChatResilient } from "./context-management/promptChatResilient";
import { promptCompactHistory } from "./context-management/promptCompactHistory";
import { buildAutoCompactionConfig } from "./contextControl";
import type { ConversationAgentProps, ConversationAgentResult } from "./conversationRun";
import { shouldUseTerminalUserReplyRule } from "./outputSurface";
import { useStandardStreaming } from "./standardStreaming";
import { UNIFIED_TOOL_ARTIFACTS_KEY } from "./unifiedMemoryKeys";
import {
  buildUnifiedInstruction,
  buildUnifiedSystemPrompt,
  formatArtifactSummaryForInstruction,
} from "./unifiedPrompts";
import { useArtifact } from "./useArtifact";

/**
 * Runaway-safety backstop, not a working budget: the interactive loop is context-bound
 * (auto-compaction via buildAutoCompactionConfig governs occupancy) and user-attended
 * (abort/steer). Hitting this cap means a model stuck ping-ponging tools, not a long task
 * running out of allowance.
 */
const UNIFIED_MAX_TURN_STEPS = 500;

function equipPromptTokenUsageReader(): PromptTokenUsageReader {
  let latest: PromptTokenUsageSnapshot | undefined;
  let revision = 0;
  let previousOwnPromptTokens = 0;
  equipBudget({
    onUpdate: ({ delta, own }) => {
      const ownPromptDelta = own.promptTokens - previousOwnPromptTokens;
      previousOwnPromptTokens = own.promptTokens;
      // Child-agent model usage propagates into aggregate but not own. Token-metered tool usage can
      // increment prompt totals, so the item discriminator keeps both from overwriting this value.
      if (ownPromptDelta <= 0 || !delta.items.some((item) => item.type === "model")) {
        return;
      }
      latest = { revision: ++revision, promptTokens: ownPromptDelta };
    },
  });
  return { read: () => latest };
}

type ContextProps = Pick<ConversationAgentProps, "sessionId" | "turnId" | "replySurface">;

async function equipUnifiedContext(props: ContextProps): Promise<void> {
  await useUnifiedTools(props);
  await useUnifiedPrompts(props);
  equipMcpCatalog();
  equipSkillKit();
}

// Inspect the equipped prefix in an isolated draft. Never execute a model turn or acquire
// MCP routes: the gateway schemas are identical for every dispatch binding.
type PreviewProps = ContextProps & { observe: (prefix: ContextUpdate) => void };
const inspectPrefix = createAgentPolicy({
  policyId: "evil-jelly-context-preview",
  handler: async (ctx, observe: PreviewProps["observe"]) => {
    observe({ messages: ctx.messages, tools: await toolsForMcpDispatch(ctx.tools, undefined) });
  },
});

export const previewUnifiedContext = createAgent<PreviewProps, void>({
  id: "evil_jelly_context_preview",
  handler: async (props) => {
    await equipUnifiedContext(props);
    await inspectPrefix(props.observe);
  },
});

async function useUnifiedTools(props: ContextProps): Promise<void> {
  const { confirmTool, requestMemoryConfirmation } = getBinding();
  const memoryRuntime = expectResource<SessionMemoryRuntime>(MEMORY_RUNTIME_PROVIDER_KEY, {
    optional: true,
  });
  const scheduleRuntime = expectResource<SessionScheduleRuntime>(SCHEDULE_RUNTIME_PROVIDER_KEY, {
    optional: true,
  });
  const writeObservation = { recordAppliedDiff: recordAppliedToolDiff };
  const editTool = augmentTool(createEditFileTool(confirmTool, writeObservation), [
    evilJellyToolLoggerMiddleware,
  ]);
  const createTool = augmentTool(createCreateFileTool(confirmTool, writeObservation), [
    evilJellyToolLoggerMiddleware,
  ]);
  const deleteTool = augmentTool(createDeleteFileTool(confirmTool, writeObservation), [
    evilJellyToolLoggerMiddleware,
  ]);

  await equipReadOnlyWorkspaceKit();
  const scratchDir = await equipAgentScratchDir(props.sessionId);
  equipRunCommandKit(path.join(path.dirname(scratchDir), "commands"));
  // Ad-hoc web lookups (web_search + read_webpage) during normal coding/chat. INV-0009 §2: the kit
  // may be equipped on UnifiedAgent; the standalone research agent stays the fan-out-ready unit.
  equipWebResearchKit({ webpageDirectory: path.join(path.dirname(scratchDir), "webpage") });
  useArtifact();
  if (memoryRuntime) {
    equipMemoryKit({
      service: memoryRuntime.service,
      runtime: memoryRuntime,
      source: {
        source: "agent_tool",
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(props.turnId ? { turnId: props.turnId } : {}),
      },
      requestConfirmation: requestMemoryConfirmation,
    });
  }

  if (scheduleRuntime) {
    equipScheduleKit({ runtime: scheduleRuntime });
  }

  equipTool(editTool);
  equipTool(createTool);
  equipTool(deleteTool);
}

async function toolsForMcpDispatch(
  baseTools: readonly ToolDefinition[],
  factory: McpDispatchBindingFactory | undefined,
): Promise<readonly ToolDefinition[]> {
  const dispatch = factory ? await factory() : createUnavailableMcpDispatch();
  const withoutGateways = baseTools.filter(
    (tool) =>
      tool.name !== MCP_REFERENCE_TOOL_NAME &&
      tool.name !== MCP_REQUEST_TOOL_NAME &&
      tool.name !== MCP_CALL_TOOL_NAME,
  );
  const gatewayTools = createMcpGatewayToolsForDispatch(dispatch).map((tool) =>
    augmentTool(tool as unknown as ToolDefinition, [evilJellyToolLoggerMiddleware]),
  );
  return [...withoutGateways, ...gatewayTools] as unknown as ToolDefinition[];
}

async function useUnifiedPrompts(props: ContextProps): Promise<void> {
  const memoryRuntime = expectResource<SessionMemoryRuntime>(MEMORY_RUNTIME_PROVIDER_KEY, {
    optional: true,
  });
  const scheduleRuntime = expectResource<SessionScheduleRuntime>(SCHEDULE_RUNTIME_PROVIDER_KEY, {
    optional: true,
  });
  const [artifacts] = equipMemory<Record<string, string>>(UNIFIED_TOOL_ARTIFACTS_KEY, {});
  const artifactSummary = formatArtifactSummaryForInstruction(artifacts);
  const workspaceRuleBlock = await buildWorkspaceRuleInstructionBlock();
  const scratchDir = await equipAgentScratchDir(props.sessionId);

  equipSystem(buildUnifiedSystemPrompt({ workspaceRuleBlock }));
  equipInstruction(
    buildUnifiedInstruction({
      scratchDir,
      artifactSummary,
      useTerminalUserReplyRule: shouldUseTerminalUserReplyRule(props.replySurface),
      scheduleEnabled: Boolean(scheduleRuntime),
    }),
  );
  if (memoryRuntime?.epoch.instruction) {
    equipInstruction(memoryRuntime.epoch.instruction);
  }
}

/**
 * /compress reuses the auto-compaction summarization path (`runContextCompaction` via
 * promptCompactHistory): one no-tools side turn over the persisted history — only the trigger is
 * manual. The caller keeps the full toolkit equipped so the request shares the session's
 * [system][tools][history...] prompt-cache prefix (see summarizeCompactionInput).
 */
async function runManualCompression(
  props: ConversationAgentProps,
  memoryRuntime?: SessionMemoryRuntime,
): Promise<ConversationAgentResult> {
  try {
    // Summarize the persisted history only: the synthetic "/compress" user turn must not be
    // picked up as a kept-verbatim recent user message.
    const history = await materializeMessageHistory(
      props.history ?? [],
      props.sessionBlobRoot ? { blobRoot: props.sessionBlobRoot } : {},
    );
    const compactHistory = await promptCompactHistory({
      message: history,
      compaction: {
        ...buildAutoCompactionConfig(memoryRuntime),
        onContext: getBinding().status?.context,
      },
      signal: props.operationSignal,
    });
    return compactHistory
      ? { reply: "", compactHistory }
      : { reply: "Compression failed: summarization produced no usable summary." };
  } catch (error) {
    if (isAbortError(error)) {
      return { reply: "Compression interrupted by user." };
    }
    throw error;
  }
}

export const UnifiedAgent = createAgent<ConversationAgentProps, ConversationAgentResult>({
  id: "evil_jelly_unified_agent",
  maxTurnSteps: UNIFIED_MAX_TURN_STEPS,
  handler: async (props) => {
    const memoryRuntime = expectResource<SessionMemoryRuntime>(MEMORY_RUNTIME_PROVIDER_KEY, {
      optional: true,
    });
    const recordToolObservation = props.sessionRecorder?.recordToolObservation?.bind(
      props.sessionRecorder,
    );
    const turnId = props.turnId;
    const toolOutcomes = new ToolOutcomeCollector();
    await equipToolObservationRecorder({
      record: async (toolCallId, block) => {
        const outcome = block.outcome
          ? {
              outcome: block.outcome,
              ...(block.exitCode !== undefined ? { exitCode: block.exitCode } : {}),
              ...(block.failureKind ? { failureKind: block.failureKind } : {}),
            }
          : undefined;
        // Capture before awaiting persistence, including sessions with no durable recorder.
        if (outcome) toolOutcomes.record(toolCallId, outcome);
        if (recordToolObservation && turnId) {
          await recordToolObservation(turnId, toolCallId, {
            toolName: block.toolName,
            summary: block.summary,
            args: block.args,
            detail: block.detail,
            metrics: block.metrics,
            approval: block.approval,
            ok: block.ok,
            ...outcome,
          });
        }
      },
    });
    await equipUnifiedContext(props);
    useStandardStreaming({
      textMode: "plain",
      onOutputStarted: () => props.onTurnProgress?.("assistant_output_started"),
    });

    if (props.operation === "compress") {
      return runManualCompression(props, memoryRuntime);
    }

    const promptTokenUsage = equipPromptTokenUsageReader();
    try {
      const messages = await materializeMessageHistory(
        props.retryHistory ?? [...(props.history ?? []), props.message],
        props.sessionBlobRoot ? { blobRoot: props.sessionBlobRoot } : {},
      );
      const result = await promptChatResilient({
        message: messages,
        pendingUserMessages: props.pendingUserMessages,
        toolsForDispatch: (baseTools) => toolsForMcpDispatch(baseTools, props.mcpBindingFactory),
        compaction: {
          ...buildAutoCompactionConfig(memoryRuntime),
          onContext: getBinding().status?.context,
        },
        initialTokenAnchor: props.initialTokenAnchor,
        promptTokenUsage,
        sessionRecorder: props.sessionRecorder,
        toolOutcomes,
        turnId: props.turnId,
        onTurnProgress: props.onTurnProgress,
        onModelRetryCheckpoint: props.onModelRetryCheckpoint,
        onModelFailureHistory: props.onModelFailureHistory,
        signal: props.operationSignal,
      });

      if (result.aborted) {
        return {
          reply: "Task has been interrupted by user.",
          delta: result.delta,
          ...(result.compactedHistory ? { compactHistory: result.compactedHistory } : {}),
          interrupted: true,
        };
      }

      return {
        reply: result.data,
        delta: result.delta,
        // When mid-loop auto-compaction ran, replace the persisted history with the compacted
        // conversation instead of appending the (pre-compaction) delta; see MainCliAgent.
        ...(result.compactedHistory ? { compactHistory: result.compactedHistory } : {}),
      };
    } catch (error) {
      if (isToolLoopExceededError(error)) {
        return {
          reply:
            `Stopped at the runaway-safety cap of ${UNIFIED_MAX_TURN_STEPS} model turns in a ` +
            "single run. Review the work completed so far and continue with a narrowed " +
            "follow-up request.",
        };
      }
      throw error;
    }
  },
});
