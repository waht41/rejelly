import type { RecentUsage } from "../../shared/session/recentUsage";
/** CLI application router for one interactive conversation session. */

import { createAgent, expectResource, isAbortError, type Message, reborn } from "@rejelly/core";
import type { McpSessionControl } from "../../domains/mcp/management/sessionControl";
import {
  MEMORY_RUNTIME_PROVIDER_KEY,
  type SessionMemoryRuntime,
} from "../../domains/memory/runtime/sessionMemoryRuntime";
import {
  SCHEDULE_RUNTIME_PROVIDER_KEY,
  type SessionScheduleRuntime,
} from "../../domains/schedule/runtime";
import type { SessionRecorder } from "../../domains/session/recorder/sessionRecorder";
import {
  materializeMessageHistory,
  materializeMessageImageBlobs,
} from "../../domains/session/repository/sessionMessageMaterializer";
import type {
  SessionBudget,
  SessionContextTokenAnchor,
  SessionStoragePaths,
} from "../../domains/session/repository/sessionStore";
import { resumeSession } from "../../domains/session/repository/sessionStore";
import {
  SKILL_RUNTIME_PROVIDER_KEY,
  type SkillRuntimeSnapshot,
} from "../../domains/skills/agent/skillRuntime";
import { equipAgentFileAccess } from "../../domains/workspace/file-access/agentFileAccess";
import { equipAgentScratchDir } from "../../domains/workspace/scratch";
import { resolveContextLimits } from "../../features/unified/contextControl";
import type { ConversationAgentProps } from "../../features/unified/conversationRun";
import { previewUnifiedContext, UnifiedAgent } from "../../features/unified/UnifiedAgent";
import { env } from "../../shared/configuration/env";
import { countConversationTurns } from "../../shared/conversation/compactionMessages";
import { getWorkspaceRoot } from "../../shared/fs-policy/workspace-context";
import type { EvilJellyBindings } from "../../shared/host/bindings";
import { getBinding, setBinding } from "../../shared/host/context";
import {
  createSessionMcpState,
  type SessionMcpState,
} from "../../shared/model/mcp/sessionMcpState";
import {
  isPromptInputSemanticallyEmpty,
  type PromptInput,
  promptInputCommandText,
  promptInputPlainText,
  textPromptInput,
} from "../../shared/model/prompt/promptInput";
import { startupTimeline } from "../../shared/profile/startup/timeline";
import { registerInterruptibleTask } from "../../shared/task-interruption/taskStack";
import {
  formatSessionStatus,
  formatTokenUsageLine,
} from "../conversation-display/session-summary/format";
import { setRunningCommandHandler } from "../submission-dispatch/dispatcher";
import { createActiveTurnCommands } from "./activeTurnCommands";
import { type ConversationSession, equipConversationSession } from "./conversationSession";
import { tryRequestResume } from "./interactive/resume";
import type { ConversationLoopControl } from "./interactive/runControl";
import { handleMcpCommand, isMcpLocalCommand } from "./mcpCommands";
import { handleMemoryCommand, isMemoryLocalCommand } from "./memoryCommands";
import {
  buildSchedulePromptText,
  handleScheduleCommand,
  isScheduleLocalCommand,
  isSchedulePromptCommand,
} from "./scheduleCommands";
import {
  handleSkillsCommand,
  isSkillsLocalCommand,
  type SkillDoctorReport,
} from "./skillsCommands";
import {
  abandonPendingConversationTurn,
  type ConversationTurnRuntime,
  executeConversationTurn,
  executeScheduledTurn,
  type ResolveMcpUserInput,
  resumeConversationTurn,
  retryConversationTurn,
} from "./turnExecution";
import {
  recoveryActivityWarning,
  type TurnExecutionResult,
  type TurnRecoveryState,
} from "./turnRecovery";

export interface MainCliAgentProps extends EvilJellyBindings {
  runLoopControl: ConversationLoopControl;
  /** Durable session id; when set, each completed turn is persisted locally for resume. */
  sessionId?: string;
  /** Current run segment traceId, recorded in the session's trace chain. */
  traceId?: string;
  /** Restored active model context seeded as message_history on resume. */
  seedContext?: Message[];
  /** Session image store consulted only when a model policy materializes durable locators. */
  sessionBlobRoot?: string;
  /** Journal/blob roots used by runtime /resume discovery and loading. */
  sessionStorage?: SessionStoragePaths;
  /** App version used when refreshing the current durable Session after interruption. */
  sessionAppVersion?: string;
  /** Cumulative usage carried back from a resumed session, used as the /status base. */
  seedBudget?: SessionBudget;
  seedRecentUsage?: RecentUsage;
  /** Resume-validated association between seedContext and the latest provider prompt count. */
  seedContextTokenAnchor?: SessionContextTokenAnchor;
  /** Session-level MCP authorization state recovered from its V3 projection. */
  seedMcpState?: SessionMcpState;
  /** Latest durable interrupted/error Turn available to `/continue` after resume. */
  seedRecovery?: TurnRecoveryState;
  resolveMcpUserInput?: ResolveMcpUserInput;
  /** Replay-only mode: do not read from or write to durable local sessions. */
  isolateSessionState?: boolean;
  /** Session V3 writer. Undefined only for ephemeral or isolated runs. */
  sessionRecorder?: SessionRecorder;
  /** Composition-root factory for immutable per-model-dispatch MCP bindings. */
  mcpBindingFactory?: ConversationAgentProps["mcpBindingFactory"];
  /** Interactive status/reload/trust operations over the process-owned MCP runtime. */
  mcpSessionControl?: McpSessionControl;
  /** Fresh read-only Skill scan for the local `/skills doctor` command. */
  diagnoseSkills?: () => Promise<SkillDoctorReport>;
}

type RouterIntent =
  | { kind: "empty" }
  | { kind: "exit" }
  | { kind: "clear" }
  | { kind: "status" }
  | { kind: "compress" }
  | { kind: "continue" }
  | { kind: "resume"; rawInput: string }
  | { kind: "mcp"; rawInput: string }
  | { kind: "memory"; rawInput: string }
  | { kind: "skills"; rawInput: string }
  | { kind: "schedule_local"; rawInput: string }
  | { kind: "schedule_prompt"; rawInput: string }
  | { kind: "message"; promptInput: PromptInput; userInput: string };

interface RouterRuntime {
  props: MainCliAgentProps;
  host: EvilJellyBindings;
  session: ConversationSession;
  skillSnapshot?: SkillRuntimeSnapshot;
  memoryRuntime?: SessionMemoryRuntime;
  scheduleRuntime?: SessionScheduleRuntime;
}

function classifyRouterIntent(promptInput: PromptInput): RouterIntent {
  if (isPromptInputSemanticallyEmpty(promptInput)) {
    return { kind: "empty" };
  }
  const commandText = promptInputCommandText(promptInput)?.trim();
  const normalized = commandText?.toLowerCase();
  if (normalized === "/exit" || normalized === "exit") return { kind: "exit" };
  if (normalized === "/clear") return { kind: "clear" };
  if (normalized === "/status") return { kind: "status" };
  if (normalized === "/compress") return { kind: "compress" };
  if (normalized === "/continue") return { kind: "continue" };
  if (normalized === "/resume" || normalized?.startsWith("/resume ")) {
    return { kind: "resume", rawInput: commandText! };
  }
  if (commandText && isMemoryLocalCommand(commandText)) {
    return { kind: "memory", rawInput: commandText };
  }
  if (commandText && isMcpLocalCommand(commandText)) {
    return { kind: "mcp", rawInput: commandText };
  }
  if (commandText && isSkillsLocalCommand(commandText)) {
    return { kind: "skills", rawInput: commandText };
  }
  if (commandText && isScheduleLocalCommand(commandText)) {
    return { kind: "schedule_local", rawInput: commandText };
  }
  if (commandText && isSchedulePromptCommand(commandText)) {
    return { kind: "schedule_prompt", rawInput: commandText };
  }
  return { kind: "message", promptInput, userInput: promptInputPlainText(promptInput).trim() };
}

async function handleExit(runtime: RouterRuntime): Promise<void> {
  await abandonCurrentRecovery(runtime);
  await runtime.props.sessionRecorder?.endSegment({
    status: "completed",
    reason: "exit",
    budget: runtime.session.currentBudget(),
  });
  runtime.host.logSystemEvent("Goodbye.\n");
}

async function handleClear(runtime: RouterRuntime): Promise<void> {
  await abandonCurrentRecovery(runtime);
  const previousBudget = runtime.session.currentBudget();
  runtime.host.clearHistory?.();
  runtime.host.clearScreen?.();
  runtime.host.showSessionBanner?.();
  const summary = [formatTokenUsageLine(previousBudget)];
  if (runtime.props.sessionId && runtime.session.history.length > 0) {
    summary.push(`To continue the previous session, run /resume ${runtime.props.sessionId}`);
  }
  runtime.host.logSystemEvent(`${summary.join("\n")}\n`);
  await runtime.props.sessionRecorder?.endSegment({
    status: "completed",
    reason: "new_session",
    budget: previousBudget,
  });
  runtime.props.runLoopControl.request({ type: "new_session" });
}

async function runInterruptibleConversationOperation<T>(
  name: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const unregisterTask = registerInterruptibleTask({
    type: "agent_thinking",
    name,
    abort: (reason) => {
      if (!controller.signal.aborted) {
        controller.abort(new DOMException(reason || "Stopped by user", "AbortError"));
      }
    },
  });

  try {
    return await operation(controller.signal);
  } finally {
    unregisterTask();
  }
}

async function initializeStatus({ host, props, session }: RouterRuntime): Promise<void> {
  const status = host.status;
  if (!status?.reset(props.traceId, props.seedRecentUsage)) return;
  const seed = session.contextTokenAnchor();
  const observe: typeof status.context = ({ messages: prefix, tools }) => {
    const messages = [...prefix, ...session.history];
    status.context({
      messages,
      tools,
      anchor: seed
        ? {
            promptTokens: seed.promptTokens,
            messages: messages.slice(0, prefix.length + seed.messageCount),
          }
        : undefined,
    });
  };
  try {
    await previewUnifiedContext({ sessionId: props.sessionId, observe });
  } catch (error) {
    if (isAbortError(error)) throw error;
    // A failed preview must not prevent the user from entering commands.
    if (session.history.length) observe({ messages: [] });
  }
}

function publishStatus(runtime: RouterRuntime, open = false): void {
  const { host, session, props } = runtime;
  if (!host.status) return;
  const skills = runtime.skillSnapshot?.catalog.size ?? 0;
  const { selectedServerIds, toolGrants } = session.mcpState();
  const servers = props.mcpSessionControl?.status(selectedServerIds);
  host.status.update(
    {
      sessionId: props.sessionId ?? "(ephemeral)",
      workspace: getWorkspaceRoot(),
      turns: countConversationTurns(session.history),
      budget: session.currentBudget(),
      ...resolveContextLimits(),
      skills,
      memories: runtime.memoryRuntime?.epoch.entries.length ?? 0,

      mcp: servers && {
        configured: servers.length,
        ready: servers.filter((server) => server.connection === "ready").length,
        routable: servers.filter((server) => server.routable).length,
      },
      servers: selectedServerIds,
      grants: toolGrants.length,
    },
    open,
  );
}

function handleStatus(runtime: RouterRuntime): void {
  if (runtime.host.status) {
    publishStatus(runtime, true);
    return;
  }
  runtime.host.logSystemEvent(
    formatSessionStatus({
      sessionId: runtime.props.sessionId ?? "(ephemeral)",
      workspace: getWorkspaceRoot(),
      turns: countConversationTurns(runtime.session.history),
      budget: runtime.session.currentBudget(),
      modelId: env.OPENAI_MODEL_ID,
      protocol: env.OPENAI_API_PROTOCOL,
      contextWindow: env.OPENAI_CONTEXT_WINDOW,
    }),
  );
}

async function handleCompress(runtime: RouterRuntime): Promise<void> {
  const recovery = runtime.session.recoveryState();
  // A pending retry owns the latest request, including its user input and completed tools, which
  // may not have reached session.history yet. Keep it intact until compression actually succeeds.
  const history =
    recovery?.strategy === "retry_same_turn"
      ? (recovery.retryHistory ?? [...runtime.session.history, recovery.userMessage])
      : runtime.session.history;
  if (history.length === 0) {
    runtime.host.logSystemEvent("Nothing to compress yet.\n");
    return;
  }
  const beforeMessageCount = history.length;
  runtime.host.logSystemEvent("Compressing session history…\n");
  const result = await runInterruptibleConversationOperation(
    "session_compression",
    (operationSignal) =>
      UnifiedAgent({
        history,
        operation: "compress",
        sessionBlobRoot: runtime.props.sessionBlobRoot,
        operationSignal,
      }),
  );
  if (!result.compactHistory) {
    runtime.host.logSystemEvent(`${result.reply || "Compression failed."}\n`);
    return;
  }

  runtime.session.replaceHistory(result.compactHistory);
  runtime.session.clearContextTokenAnchor();
  runtime.session.clearLastContextUsage();
  if (recovery?.strategy === "retry_same_turn") {
    // Both /continue and abandoning this task consume retryHistory. Once compression succeeds,
    // neither path may restore the discarded request over the new active context.
    runtime.session.setRecoveryState({ ...recovery, retryHistory: result.compactHistory });
  }
  if (runtime.props.sessionRecorder) {
    await runtime.props.sessionRecorder.recordCompaction({
      trigger: "manual",
      replacementHistory: result.compactHistory,
      beforeMessageCount,
    });
  }
  runtime.host.logSystemEvent(
    `Session compressed: ${beforeMessageCount} messages → ${result.compactHistory.length} messages.\n`,
  );
}

async function handleResume(runtime: RouterRuntime, rawInput: string): Promise<boolean> {
  if (runtime.props.isolateSessionState) {
    runtime.host.logSystemEvent("Resume is disabled during mock replay.\n");
    return false;
  }
  if (
    !(await tryRequestResume(
      rawInput,
      runtime.props.sessionId,
      runtime.host,
      runtime.props.runLoopControl,
      runtime.props.sessionStorage,
    ))
  ) {
    return false;
  }
  await abandonCurrentRecovery(runtime);
  await runtime.props.sessionRecorder?.endSegment({
    status: "completed",
    reason: "switch_session",
    budget: runtime.session.currentBudget(),
  });
  return true;
}

async function handleMemory(runtime: RouterRuntime, rawInput: string): Promise<void> {
  const memoryRuntime = runtime.memoryRuntime;
  if (!memoryRuntime) {
    runtime.host.logSystemEvent("Persistent memory is unavailable in this runtime.\n");
    return;
  }
  await handleMemoryCommand(rawInput, {
    service: memoryRuntime.service,
    runtime: memoryRuntime,
    sessionId: runtime.props.sessionId,
    requestConfirmation: runtime.host.requestMemoryConfirmation,
    requestMemoryManager: runtime.host.requestMemoryManager,
    revealMemoryFile: runtime.host.revealMemoryFile,
    logSystem: runtime.host.logSystemEvent,
  });
}

async function handleMcp(runtime: RouterRuntime, rawInput: string): Promise<void> {
  await handleMcpCommand(rawInput, {
    control: runtime.props.mcpSessionControl,
    selectedServerIds: () => runtime.session.mcpState().selectedServerIds,
    setSelectedServerIds: (selectedServerIds) =>
      runtime.session.setMcpState(
        createSessionMcpState({ ...runtime.session.mcpState(), selectedServerIds }),
      ),
    recordSelection: async (selectedServerIds) => {
      await runtime.props.sessionRecorder?.recordMcpSelection(selectedServerIds, "command");
    },
    sessionToolGrants: () => runtime.session.mcpState().toolGrants,
    setSessionToolGrants: (toolGrants) =>
      runtime.session.setMcpState(
        createSessionMcpState({ ...runtime.session.mcpState(), toolGrants }),
      ),
    recordToolGrants: async (toolGrants) => {
      await runtime.props.sessionRecorder?.recordMcpToolGrants(toolGrants, "command");
    },
    agentMode: () => runtime.host.getAgentMode?.() ?? "normal",
    requestChoice: runtime.host.requestChoice,
    ...(runtime.host.requestMcpManager ? { requestManager: runtime.host.requestMcpManager } : {}),
    ...(runtime.host.dismissMcpManager ? { dismissManager: runtime.host.dismissMcpManager } : {}),
    logSystem: runtime.host.logSystemEvent,
  });
}

async function handleSkills(runtime: RouterRuntime, rawInput: string): Promise<void> {
  await handleSkillsCommand(rawInput, {
    snapshot: runtime.skillSnapshot,
    diagnose: runtime.props.diagnoseSkills,
    requestSkillManager: runtime.host.requestSkillManager,
    openSkillFolder: runtime.host.openSkillFolder,
    logSystem: runtime.host.logSystemEvent,
  });
}

function handleSchedule(runtime: RouterRuntime, rawInput: string): void {
  handleScheduleCommand(rawInput, {
    runtime: runtime.scheduleRuntime,
    logSystem: runtime.host.logSystemEvent,
  });
}

function formatPersistenceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function applyTurnResult(runtime: RouterRuntime, result: TurnExecutionResult): void {
  if (result.status === "completed" || result.status === "withdrawn") {
    runtime.session.clearRecoveryState();
    return;
  }
  if (result.status === "blocked") {
    runtime.session.clearRecoveryState();
    const nextStep = result.suggestedCommand
      ? ` Run ${result.suggestedCommand} before trying again.`
      : result.suggestedAction
        ? ` ${result.suggestedAction}`
        : "";
    runtime.host.logSystemEvent(
      `\n[System] Current task cannot continue: ${result.message}.${nextStep}\n`,
    );
    return;
  }
  runtime.session.setRecoveryState(result.recovery);
  const label =
    result.status === "recoverable" ? `failed: ${result.recovery.message}` : "was interrupted";
  const activityWarning = recoveryActivityWarning(result.recovery.toolActivity);
  runtime.host.logSystemEvent(
    `\n[System] Current task ${label}. Returning to router.${activityWarning} Use /continue to continue the task.\n`,
  );
}

function conversationTurnRuntime(runtime: RouterRuntime): ConversationTurnRuntime {
  return {
    host: runtime.host,
    session: runtime.session,
    sessionRecorder: runtime.props.sessionRecorder,
    sessionId: runtime.props.sessionId,
    sessionBlobRoot: runtime.props.sessionBlobRoot,
    skillSnapshot: runtime.skillSnapshot,
    memoryRuntime: runtime.memoryRuntime,
    resolveMcpUserInput: runtime.props.resolveMcpUserInput,
    mcpBindingFactory: runtime.props.mcpBindingFactory,
    mcpSessionControl: runtime.props.mcpSessionControl,
    runInterruptibleOperation: runInterruptibleConversationOperation,
  };
}

async function runConversationOperation(
  runtime: RouterRuntime,
  operation: (turnRuntime: ConversationTurnRuntime) => Promise<TurnExecutionResult>,
): Promise<void> {
  const activeCommands = createActiveTurnCommands({
    showStatus: () => handleStatus(runtime),
    handleSkills: (commandText) => handleSkills(runtime, commandText),
    handleMemory: (commandText) => handleMemory(runtime, commandText),
    handleMcp: (commandText) => handleMcp(runtime, commandText),
    handleSchedule: (commandText) => handleSchedule(runtime, commandText),
    immediateStatus: !!runtime.host.status,
    runAtSafeOutputBoundary: runtime.host.runAtSafeOutputBoundary,
    logFailure: (error) =>
      runtime.host.logSystemEvent(`Background command failed: ${formatPersistenceError(error)}\n`),
  });
  const disposeRunningCommands = setRunningCommandHandler(activeCommands.handle);
  runtime.host.status?.setTurnActive(true);
  try {
    const result = await operation(conversationTurnRuntime(runtime));
    if (result.status === "completed") {
      await activeCommands.waitForPending();
      activeCommands.flushDeferred();
    }
    applyTurnResult(runtime, result);
  } finally {
    runtime.host.status?.setTurnActive(false);
    activeCommands.dispose();
    disposeRunningCommands();
  }
}

async function runConversationTurn(
  runtime: RouterRuntime,
  promptInput: PromptInput,
): Promise<void> {
  await runConversationOperation(runtime, (turnRuntime) =>
    executeConversationTurn(turnRuntime, promptInput),
  );
}

async function runRetriedConversationTurn(
  runtime: RouterRuntime,
  recovery: NonNullable<ReturnType<ConversationSession["recoveryState"]>>,
): Promise<void> {
  await runConversationOperation(runtime, (turnRuntime) =>
    retryConversationTurn(turnRuntime, recovery),
  );
}

async function abandonCurrentRecovery(runtime: RouterRuntime): Promise<void> {
  const recovery = runtime.session.recoveryState();
  await abandonPendingConversationTurn(conversationTurnRuntime(runtime), recovery);
  runtime.session.clearRecoveryState();
}

async function refreshInterruptedSessionContext(runtime: RouterRuntime): Promise<void> {
  const { sessionId, sessionAppVersion, sessionStorage } = runtime.props;
  if (!sessionId || !sessionAppVersion) return;
  const record = await resumeSession(getWorkspaceRoot(), sessionId, {
    originator: "evil-jelly-cli",
    appVersion: sessionAppVersion,
    ...sessionStorage,
  });
  if (!record) return;
  runtime.session.replaceHistory(
    await materializeMessageHistory(record.messages, {
      ...(sessionStorage?.blobRoot ? { blobRoot: sessionStorage.blobRoot } : {}),
    }),
  );
}

export const MainCliAgent = createAgent<MainCliAgentProps, void>({
  id: "evil_jelly_cli_router",
  handler: async (props) => {
    await setBinding(props);
    await equipAgentFileAccess();
    await equipAgentScratchDir(props.sessionId);
    const host = getBinding();
    const session = equipConversationSession(
      {
        seedContext: props.seedContext,
        seedBudget: props.seedBudget,
        seedContextTokenAnchor: props.seedContextTokenAnchor,
        seedMcpState: props.seedMcpState,
        seedRecovery: props.seedRecovery,
        initialImageOrdinal: props.sessionRecorder?.nextImageOrdinal,
      },
      host,
    );
    const memoryRuntime = expectResource<SessionMemoryRuntime>(MEMORY_RUNTIME_PROVIDER_KEY, {
      optional: true,
    });
    const scheduleRuntime = expectResource<SessionScheduleRuntime>(SCHEDULE_RUNTIME_PROVIDER_KEY, {
      optional: true,
    });
    const runtime: RouterRuntime = {
      props,
      host,
      session,
      skillSnapshot: expectResource<SkillRuntimeSnapshot>(SKILL_RUNTIME_PROVIDER_KEY, {
        optional: true,
      }),
      memoryRuntime,
      scheduleRuntime,
    };

    try {
      await initializeStatus(runtime);
      publishStatus(runtime);
      host.setAvailableMemories?.(
        memoryRuntime?.epoch.entries.map((entry) => ({
          id: entry.id,
          scope: entry.scope,
          title: entry.title,
          summary: entry.summary,
        })) ?? [],
      );
      const nextEvent = host.getNextEvent
        ? await host.getNextEvent()
        : { kind: "user_input" as const, input: await host.getInput() };
      startupTimeline.emitLateMilestone("first_input_dispatched");
      if (nextEvent.kind === "scheduled_wakeup") {
        if (session.recoveryState()) {
          host.logSystemEvent(
            `\n[Schedule] Deferred wakeup ${nextEvent.scheduleId} (${nextEvent.label}) because a previous task is awaiting /continue.\n`,
          );
          return reborn();
        }
        await runConversationOperation(runtime, (turnRuntime) =>
          executeScheduledTurn(turnRuntime, nextEvent),
        );
        return reborn();
      }
      const lineInput = nextEvent.input;
      const intent = classifyRouterIntent(lineInput);
      switch (intent.kind) {
        case "empty":
          host.onDetailUpdate?.("Ready");
          host.onPhaseUpdate?.("idle");
          return reborn();
        case "exit":
          await handleExit(runtime);
          return;
        case "clear":
          await handleClear(runtime);
          return;
        case "status":
          handleStatus(runtime);
          return reborn();
        case "compress":
          await handleCompress(runtime);
          return reborn();
        case "continue": {
          const recovery = session.recoveryState();
          if (!recovery) {
            host.logSystemEvent("No failed or interrupted task is available to continue.\n");
            return reborn();
          }
          session.clearRecoveryState();
          if (recovery.strategy === "retry_same_turn") {
            await runRetriedConversationTurn(runtime, recovery);
            return reborn();
          }
          await refreshInterruptedSessionContext(runtime);
          session.ensureHistoryIncludes(
            await materializeMessageImageBlobs(recovery.userMessage, {
              ...(runtime.props.sessionBlobRoot ? { blobRoot: runtime.props.sessionBlobRoot } : {}),
            }),
          );
          await runConversationOperation(runtime, (turnRuntime) =>
            resumeConversationTurn(turnRuntime, recovery),
          );
          return reborn();
        }
        case "resume":
          if (await handleResume(runtime, intent.rawInput)) return;
          return reborn();
        case "mcp":
          await handleMcp(runtime, intent.rawInput);
          return reborn();
        case "memory":
          await handleMemory(runtime, intent.rawInput);
          return reborn();
        case "skills":
          await handleSkills(runtime, intent.rawInput);
          return reborn();
        case "schedule_local":
          handleSchedule(runtime, intent.rawInput);
          return reborn();
        case "schedule_prompt": {
          if (!scheduleRuntime) {
            host.logSystemEvent("Session schedules are unavailable in this runtime.\n");
            return reborn();
          }
          await abandonCurrentRecovery(runtime);
          await runConversationTurn(
            runtime,
            textPromptInput(buildSchedulePromptText(intent.rawInput)),
          );
          return reborn();
        }
        case "message": {
          const autoCancelled = scheduleRuntime?.onUserInput() ?? [];
          if (autoCancelled.length > 0) {
            const ids = autoCancelled.map((entry) => entry.id).join(", ");
            host.logSystemEvent(`[Schedule] Auto-cancelled on user input: ${ids}\n`);
          }
          await abandonCurrentRecovery(runtime);
          await runConversationTurn(runtime, intent.promptInput);
          return reborn();
        }
      }
    } catch (error) {
      if (isAbortError(error)) {
        host.logSystemEvent("\n[System] Current task aborted. Returning to router.\n");
        return reborn();
      }
      throw error;
    }
  },
});
