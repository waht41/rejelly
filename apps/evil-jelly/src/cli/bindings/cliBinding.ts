/**
 * Wires Ink Dashboard UI to {@link EvilJellyBindings}.
 */

import { env, getReviewEndpointFromEnv } from "../../shared/configuration/env";
import { getWorkspaceRoot } from "../../shared/fs-policy/workspace-context";
import type { EvilJellyBindings } from "../../shared/host/bindings";
import type {
  PromptChoiceRequest,
  PromptChoiceView,
  PromptInputBindings,
} from "../../shared/host/inputBindings";
import type { AgentModeBindings } from "../../shared/host/modeBindings";
import type { ConversationPresentationBindings } from "../../shared/host/presentationBindings";
import type { ToolConfirmationBindings } from "../../shared/host/toolConfirmationBindings";
import { formatStartupTimelineSummary } from "../../shared/profile/startup/summary";
import { startupTimeline } from "../../shared/profile/startup/timeline";
import { resetInterruptibleTaskStack } from "../../shared/task-interruption/taskStack";
import {
  resetAnswerTranscriptSession,
  useAnswerTranscriptStore,
} from "../conversation-display/answer-transcript/viewStore";
import {
  createStatusBindings,
  useSessionStatus,
} from "../conversation-display/session-summary/statusStore";
import { resetToolTranscriptViewSession } from "../conversation-display/tool-transcript/viewStore";
import {
  resetOutputSession,
  TOOL_FULL_CAP,
  useOutputStore,
} from "../conversation-display/useOutputStore";
import { createInteractiveShell } from "../interactive-shell/inkLifecycle";
import { createInteractiveSubmission } from "../interactive-shell/submission";
import { resetComposerProfiler } from "../message-composer/composerProfiler";
import {
  resetComposerSession,
  useComposerSession,
} from "../message-composer/session/composerSession";
import { useDecisionStore } from "../operator-decision/decisionStore";
import type {
  DecisionView,
  ManagerActionFor,
  ManagerDecisionKind,
  ManagerDecisionRequest,
  ManagerRequestFor,
} from "../operator-decision/model";
import {
  createOperatorDecision,
  resetOperatorDecisionSession,
} from "../operator-decision/operatorDecision";
import { resetSubmissionDispatch } from "../submission-dispatch/dispatcher";
import { resetModeSession, useModeStore } from "../tool-approval/approvalModeStore";
import { createToolApproval } from "../tool-approval/createToolApproval";
import type { InteractiveRunControl } from "../unified-conversation/interactive/runControl";
import { createInkRequestMemoryConfirmation } from "./memoryConfirmation";
import { revealMemoryFileInExplorer } from "./openMemoryStore";
import { openSkillFolderInFileManager } from "./openSkillFolder";
import { createTerminalBell } from "./terminalBell";

function toDecisionView(view?: PromptChoiceView): DecisionView | undefined {
  if (view === undefined) {
    return undefined;
  }
  if (view.type === "none") {
    return { type: "none" };
  }
  return view;
}

function resetCliBindingSession(): void {
  resetSubmissionDispatch();
  resetOperatorDecisionSession();
  resetComposerSession();
  resetComposerProfiler();
  resetOutputSession();
  useSessionStatus.setState(useSessionStatus.getInitialState(), true);
  resetModeSession();
  resetToolTranscriptViewSession();
  resetAnswerTranscriptSession();
  resetInterruptibleTaskStack("CLI binding session reset");
}

function createInkRequestChoice(): PromptInputBindings["requestChoice"] {
  const decision = createOperatorDecision();
  return async (request: PromptChoiceRequest): Promise<string> => {
    return decision.run(async (session) => {
      useOutputStore.getState().setPhase("awaiting_user", "Waiting for user choice…");
      const selected = await session.requestChoice({
        ...request,
        view: toDecisionView(request.view),
      });
      useOutputStore.getState().resumeWork("Running…");
      return selected;
    });
  };
}

const MANAGER_PHASE_DETAIL: Record<ManagerDecisionKind, string> = {
  mcp: "Managing MCP servers…",
  memory: "Browsing persistent memory…",
  skill: "Browsing local Skills…",
};

function createInkRequestManager(): <K extends ManagerDecisionKind>(
  kind: K,
  request: ManagerRequestFor<K>,
) => Promise<ManagerActionFor<K>> {
  const decision = createOperatorDecision();
  return async <K extends ManagerDecisionKind>(
    kind: K,
    request: ManagerRequestFor<K>,
  ): Promise<ManagerActionFor<K>> =>
    decision.run(async (session) => {
      useOutputStore.getState().setPhase("awaiting_user", MANAGER_PHASE_DETAIL[kind]);
      const result = await session.requestManager({ kind, request } as ManagerDecisionRequest);
      useOutputStore.getState().resumeWork("Running…");
      if (result.kind !== kind) {
        throw new Error(
          `Manager decision kind mismatch: expected ${kind}, received ${result.kind}`,
        );
      }
      return result.action as ManagerActionFor<K>;
    });
}

function createOutputBindings(
  bell: ReturnType<typeof createTerminalBell>,
): ConversationPresentationBindings {
  const out = () => useOutputStore.getState();

  return {
    printOut: (message: string) => {
      out().appendStream(message);
    },
    logToolRound: (calls: number) => {
      out().logToolRound(calls);
    },
    logToolStart: (start) => out().beginTool(start),
    appendToolOutput: (toolCallId: string, chunk: string) => {
      out().appendToolOutput(toolCallId, chunk);
    },
    logUserMessage: (message, presentation) => {
      out().logUser(message, presentation);
    },
    logAssistantMessage: (message: string) => {
      out().logAssistant(message);
    },
    logSystemEvent: (message: string) => {
      out().logSystem(message);
    },
    hydrateHistory: (items) => {
      out().hydrateHistory(items);
      useAnswerTranscriptStore.getState().hydrate(items);
    },
    onTranscriptTurn: (update) => {
      out().updateTranscriptTurn(update);
      useAnswerTranscriptStore.getState().updateTurn(update);
      bell.turnUpdated(update);
    },
    clearHistory: () => {
      out().clearHistory();
      resetAnswerTranscriptSession();
    },
    logToolBlock: (block) => {
      const full =
        block.fullResult.length > TOOL_FULL_CAP
          ? block.fullResult.slice(0, TOOL_FULL_CAP)
          : block.fullResult;
      out().logTool({ ...block, fullResult: full });
    },
    onDetailUpdate: (detail: string) => {
      out().setDetail(detail);
    },
    onPhaseUpdate: (phase, detail) => {
      out().setPhase(phase, detail);
    },
    onReconnectUpdate: (progress) => {
      out().setReconnectProgress(progress);
    },
    onToolCallGenerationUpdate: (progress) => {
      out().setToolCallGeneration(progress);
    },
    runAtSafeOutputBoundary: (operation) => out().runAtSafeOutputBoundary(operation),
    onTurnStart: () => {
      out().beginTurn();
    },
    onInputPreparationEnd: () => out().setPreparingInput(null),
    setActiveSchedules: (schedules) => out().setActiveSchedules(schedules),
  };
}

/** Session banner at the top of a fresh view: model + workspace directory (startup, /clear). */
function showSessionBanner(version: string): void {
  useOutputStore.getState().logBanner({
    model: env.OPENAI_MODEL_ID,
    dir: getWorkspaceRoot(),
    version,
  });
}

function logCliStartup(
  logSystemEvent: ConversationPresentationBindings["logSystemEvent"],
  showBanner: () => void,
  reviewCliFlag: boolean | undefined,
): void {
  showBanner();
  logSystemEvent("Type a message, or / for commands (/exit to quit).");
  if (reviewCliFlag) {
    logSystemEvent(`Review enabled: ${getReviewEndpointFromEnv()}`);
  }
}

function createPromptBindings(options: {
  getInput: PromptInputBindings["getInput"];
  getNextEvent: NonNullable<PromptInputBindings["getNextEvent"]>;
  enqueueWakeup: NonNullable<PromptInputBindings["enqueueWakeup"]>;
  drainPendingWakeups: NonNullable<PromptInputBindings["drainPendingWakeups"]>;
  clearPendingWakeups: NonNullable<PromptInputBindings["clearPendingWakeups"]>;
  suspendInkForExternalProcess: <T>(fn: () => Promise<T>) => Promise<T>;
  onApprovalRequested: () => void;
}): PromptInputBindings & AgentModeBindings & ToolConfirmationBindings {
  const {
    getInput,
    getNextEvent,
    enqueueWakeup,
    drainPendingWakeups,
    clearPendingWakeups,
    suspendInkForExternalProcess,
    onApprovalRequested,
  } = options;
  const decision = createOperatorDecision(onApprovalRequested);
  const requestManager = createInkRequestManager();
  return {
    getInput,
    getNextEvent,
    enqueueWakeup,
    drainPendingWakeups,
    clearPendingWakeups,
    restoreWithdrawnInput: (input) => {
      useOutputStore.getState().setPreparingInput(null);
      useComposerSession.getState().seedDraft(input);
    },
    confirmTool: createToolApproval({
      suspendInkForExternalProcess,
      getMode: () => useModeStore.getState().mode,
      decision,
    }),
    requestMemoryConfirmation: createInkRequestMemoryConfirmation(decision),
    getAgentMode: () => useModeStore.getState().mode,
    requestChoice: createInkRequestChoice(),
    requestMcpManager: (request) => requestManager("mcp", request),
    requestMemoryManager: (request) => requestManager("memory", request),
    requestSkillManager: (request) => requestManager("skill", request),
    revealMemoryFile: async (scope) => {
      await suspendInkForExternalProcess(() =>
        revealMemoryFileInExplorer({ scope, workspaceRoot: getWorkspaceRoot() }),
      );
    },
    openSkillFolder: async (rootPath) => {
      await suspendInkForExternalProcess(() => openSkillFolderInFileManager(rootPath));
    },
    dismissMcpManager: () =>
      useDecisionStore.getState().submitManager({ kind: "mcp", action: { action: "refresh" } }),
    setAvailableSkills: (skills) => {
      useComposerSession.getState().setAvailableSkills(skills);
    },
    setAvailableMcpServers: (servers) => {
      useComposerSession.getState().setAvailableMcpServers(servers);
    },
    setAvailableMemories: (memories) => {
      useComposerSession.getState().setAvailableMemories(memories);
    },
    setNextImageOrdinal: (ordinal) => {
      useComposerSession.getState().setNextImageOrdinal(ordinal);
    },
  };
}

export interface CreateCliHostBindingsOptions {
  /** CLI package version supplied by the composition root. */
  version: string;
  envFile?: string;
  /** Passed to createInkGetInput when set (first line without prompting). */
  seedInput?: string;
  /** When true, logs review endpoint (matches CLI `--review` only, not env-only enable). */
  reviewCliFlag?: boolean;
  /** Per-invocation control shared by Ink, submission dispatch, and the interactive run loop. */
  runControl: InteractiveRunControl;
}

/**
 * Resets prompt/output stores, mounts Ink, and builds host bindings from the output store.
 * Caller owns the run flow and must call dispose when finished.
 */
export function createCliHostBindings(options: CreateCliHostBindingsOptions): {
  bindings: EvilJellyBindings;
  dispose: () => void;
} {
  const { version, seedInput, reviewCliFlag, runControl } = options;
  startupTimeline.mark("cli_bindings_started");
  resetCliBindingSession();
  useOutputStore.getState().setPhase("awaiting_user", "Starting runtime…");
  startupTimeline.mark("cli_session_reset");

  const submission = createInteractiveSubmission(
    {
      requestExit: () => runControl.loop.request({ type: "exit" }),
      requestRunAbort: runControl.segment.requestAbort,
    },
    seedInput !== undefined ? { seedLine: seedInput } : undefined,
  );
  startupTimeline.mark("cli_submission_ready");
  const lifecycle = createInteractiveShell({
    requestRunAbort: runControl.segment.requestAbort,
    cancelSubmission: submission.cancel,
  });
  startupTimeline.mark("cli_shell_ready");
  const bell = createTerminalBell();
  const outputBindings = createOutputBindings(bell);
  outputBindings.status = createStatusBindings({
    version,
    profile: options.envFile ?? "default",
    review: !!reviewCliFlag || env.REJELLY_ENABLE_REVIEW,
  });
  const reportInputReady = () => {
    const startupReport = startupTimeline.finish("input_ready");
    if (startupReport) {
      outputBindings.logSystemEvent(formatStartupTimelineSummary(startupReport));
    }
  };
  const promptBindings = createPromptBindings({
    onApprovalRequested: bell.approvalRequested,
    getInput: async () => {
      reportInputReady();
      return submission.getInput();
    },
    getNextEvent: async () => {
      reportInputReady();
      return submission.getNextEvent();
    },
    enqueueWakeup: submission.enqueueWakeup,
    drainPendingWakeups: submission.drainPendingWakeups,
    clearPendingWakeups: submission.clearPendingWakeups,
    suspendInkForExternalProcess: lifecycle.suspendForExternalProcess,
  });
  const showBanner = () => showSessionBanner(version);

  logCliStartup(outputBindings.logSystemEvent, showBanner, reviewCliFlag);
  startupTimeline.mark("cli_bindings_ready");
  return {
    bindings: {
      ...promptBindings,
      ...outputBindings,
      clearScreen: lifecycle.clearScreen,
      showSessionBanner: showBanner,
    },
    dispose: lifecycle.dispose,
  };
}
