/** Conversation display projection: transient stream + `<Static>` history for the Ink CLI. */

import { create } from "zustand";
import type {
  ActiveSchedulePresentation,
  ReconnectProgress,
  RuntimePhase,
  ToolCallGenerationProgress,
  UserMessagePresentation,
} from "../../shared/host/presentationBindings";
import type { PromptInput } from "../../shared/model/prompt/promptInput";
import {
  RESUME_VISIBLE_TURNS,
  type TranscriptItem,
  type TranscriptTurnUpdate,
  tailTranscriptByInitialTurns,
} from "../../shared/session/transcript";
import type {
  ToolApprovalAnnotation,
  ToolCallHandle,
  ToolObservationStart,
} from "../../shared/tool-observation/model";
import { AssistantStreamBuffer } from "./assistant-stream/buffer";
import {
  assistantCompletionTurns,
  assistantStreamTurn,
  bannerTurn,
  diffTurn,
  systemTurn,
  toolRoundTurn,
  toolTurn,
  userTurn,
} from "./history/entries";
import type { DiffBlockDetail, SessionBanner, ToolBlock, Turn } from "./history/model";
import { projectTranscriptHistory } from "./history/projection";
import { HistorySequence } from "./history/sequence";
import { RunningToolOutputBuffer } from "./running-tools/outputBuffer";
import {
  annotateRunningTool,
  applyRunningToolOutput,
  finishRunningTool,
  type RunningToolsState,
  startRunningTool,
} from "./running-tools/state";
import {
  beginRuntimeTurn,
  finishRuntimeToolBatch,
  idleRuntime,
  type RuntimeStatusState,
  recordRuntimeOutput,
  resumeRuntimeWork,
  transitionRuntimePhase,
  updateRuntimeReconnect,
  withRuntimeDetail,
} from "./runtime-status/state";

export const TOOL_FULL_CAP = 96_000;

const historySequence = new HistorySequence();
const assistantStream = new AssistantStreamBuffer(({ stableText, tailText }) => {
  useOutputStore.setState((state) => ({
    history:
      stableText.length === 0
        ? state.history
        : [...state.history, assistantStreamTurn(historySequence, stableText)],
    streamBuffer: tailText,
    runtime: recordRuntimeOutput(state.runtime),
  }));
});

interface OutputState extends RunningToolsState, RuntimeStatusState {
  streamBuffer: string;
  history: Turn[];
  /** The suffix from this fresh input must stay transient until retention or withdrawal. */
  pendingInput: { turnId: string; historyIndex: number } | null;
  /** Borrowed presentation-only draft; never durable history or a second resource owner. */
  preparingInput: PromptInput | null;
  /** Complete current-session tool archive; unlike visible history it is not resume-tail limited. */
  toolHistory: Turn[];
  /**
   * Turns wiped by `/clear`, kept as a frozen prefix for the Dashboard `<Static>` items.
   * Ink's `<Static>` counts already-flushed items in instance state, so its items array must
   * never shrink while mounted: shrink+repopulate in one batched render leaves that count past
   * the new items and they are silently swallowed. The screen wipe itself is `clearScreen`'s
   * job; this prefix only keeps the flushed-count bookkeeping consistent.
   */
  clearedStaticTurns: Turn[];
  toolCallGeneration: ToolCallGenerationProgress | null;
  activeSchedules: ActiveSchedulePresentation[];

  appendStream: (text: string) => void;
  beginTool: (start: ToolObservationStart) => ToolCallHandle;
  appendToolOutput: (toolCallId: string, chunk: string) => void;
  annotateTool: (toolCallId: string, approval: ToolApprovalAnnotation) => void;
  setDetail: (detail: string) => void;
  setToolCallGeneration: (progress: ToolCallGenerationProgress | null) => void;
  setReconnectProgress: (progress: ReconnectProgress) => void;
  /** Move to `phase`, optionally updating the detail in the same commit. */
  setPhase: (phase: RuntimePhase, detail?: string) => void;
  /** Anchor the turn timer at an initial user input; steers and maintenance commands never call it. */
  beginTurn: () => void;
  /** After a mid-turn user pause (confirmation), resume the phase that fits: tools running → "tool", else "working". */
  resumeWork: (detail?: string) => void;
  setPreparingInput: (input: PromptInput | null) => void;
  setActiveSchedules: (schedules: readonly ActiveSchedulePresentation[]) => void;
  logUser: (content: string, presentation?: UserMessagePresentation) => void;
  updateTranscriptTurn: (update: TranscriptTurnUpdate) => void;
  logAssistant: (content: string) => void;
  /** Head the batch a single model call issued; callers filter out single-call rounds. */
  logToolRound: (calls: number) => void;
  logTool: (block: ToolBlock) => void;
  logDiff: (diff: DiffBlockDetail) => void;
  logSystem: (content: string, options?: { oneLine?: boolean }) => void;
  logBanner: (banner: SessionBanner) => void;
  clearStream: () => void;
  clearHistory: () => void;
  hydrateHistory: (items: readonly TranscriptItem[]) => void;
  runAtSafeOutputBoundary: (operation: () => void) => () => void;
}
let assistantSegmentActive = false;
let nextSafeBoundaryOperationId = 1;
const safeBoundaryOperations = new Map<number, () => void>();

function isAtSafeOutputBoundary(): boolean {
  return !assistantSegmentActive && useOutputStore.getState().runningTools.length === 0;
}

function flushSafeBoundaryOperations(): void {
  if (!isAtSafeOutputBoundary()) return;
  for (const [id, operation] of [...safeBoundaryOperations]) {
    safeBoundaryOperations.delete(id);
    operation();
  }
}

const runningToolOutput = new RunningToolOutputBuffer((drained) => {
  useOutputStore.setState((state) => ({
    runningTools: applyRunningToolOutput(state.runningTools, drained),
  }));
});

function clearStreamState(): void {
  assistantStream.reset();
  runningToolOutput.reset();
}

export const useOutputStore = create<OutputState>((set) => ({
  streamBuffer: "",
  runningTools: [],
  runtime: idleRuntime(),
  history: [],
  toolHistory: [],
  clearedStaticTurns: [],
  pendingInput: null,
  preparingInput: null,
  toolCallGeneration: null,
  activeSchedules: [],

  appendStream: (text) => {
    assistantSegmentActive = true;
    assistantStream.append(text);
  },

  beginTool: (start) => {
    const { toolName } = start;
    assistantSegmentActive = false;
    // Numbered here, when the call starts, so parallel tools read in the order
    // the model issued them rather than the order they happen to finish in.
    const ordinal = historySequence.nextToolOrdinal();
    const handle: ToolCallHandle = {
      id: `tc_${toolName}_${ordinal}`,
      ordinal,
    };
    set((state) => {
      const patch: Partial<OutputState> = {
        runningTools: startRunningTool(state.runningTools, handle, start),
      };
      if (state.runtime.phase !== "tool") {
        // The first concurrent call owns the timer; later ones join the same phase,
        // so the counter measures the whole batch rather than restarting per tool.
        patch.runtime = transitionRuntimePhase(state.runtime, "tool");
      }
      return patch;
    });
    return handle;
  },

  appendToolOutput: (toolCallId, chunk) => {
    runningToolOutput.append(toolCallId, chunk);
  },

  annotateTool: (toolCallId, approval) =>
    set((state) => ({
      runningTools: annotateRunningTool(state.runningTools, toolCallId, approval),
    })),

  setDetail: (detail) => set((state) => ({ runtime: withRuntimeDetail(state.runtime, detail) })),

  setToolCallGeneration: (progress) => set({ toolCallGeneration: progress }),

  setReconnectProgress: (progress) =>
    set((state) => ({ runtime: updateRuntimeReconnect(state.runtime, progress) })),

  /** Anchor the turn timer; idempotent until a turn boundary resets it. */
  beginTurn: () =>
    set((state) => {
      const runtime = beginRuntimeTurn(state.runtime);
      return runtime === state.runtime ? {} : { runtime };
    }),

  /**
   * After a confirmation the agent goes back to work; the label must match the state — a tool
   * batch still draining is "Running tools", not a generic "Working" (the previous code always
   * said "working", so confirmed tools never showed their own phase).
   */
  resumeWork: (detail) =>
    set((state) => ({
      runtime: resumeRuntimeWork(state.runtime, state.runningTools.length > 0, detail),
    })),

  setPhase: (phase, detail) =>
    set((state) => {
      // Stream deltas arrive far faster than the phase changes, so a no-op must stay a no-op:
      // restarting phaseSince here would peg the per-phase stall check at 0s.
      // The turn timer is anchored only by beginTurn (the shell's initial-input record point);
      // phase transitions never start or restart it — steers and maintenance commands must not
      // move the turn boundary.
      const runtime = transitionRuntimePhase(state.runtime, phase, detail);
      return runtime === state.runtime ? {} : { runtime };
    }),

  setPreparingInput: (preparingInput) =>
    set((state) =>
      state.preparingInput === preparingInput
        ? {}
        : {
            preparingInput,
            // Acknowledge work and its preview in one frame; getInput's working update then becomes
            // a no-op instead of making the runtime wait behind another redundant UI render.
            ...(preparingInput
              ? { runtime: transitionRuntimePhase(state.runtime, "working", "Running…") }
              : {}),
          },
    ),

  logUser: (content, presentation) =>
    set((state) => ({
      preparingInput: null,
      history: [...state.history, userTurn(historySequence, content, presentation)],
    })),

  updateTranscriptTurn: (update) =>
    set((state) => {
      if (update.status === "running" && update.prompt !== undefined) {
        return { pendingInput: { turnId: update.turnId, historyIndex: state.history.length } };
      }
      const pending = state.pendingInput;
      if (
        !pending ||
        pending.turnId !== update.turnId ||
        (update.status === "running" && !update.hasProgress)
      )
        return {};
      return {
        pendingInput: null,
        ...(update.withdrawn
          ? {
              // Only this unflushed input is removed, never a same-text earlier submission.
              history: state.history.filter((_, index) => index !== pending.historyIndex),
              runtime: idleRuntime(),
            }
          : {}),
      };
    }),

  logAssistant: (content) => {
    const { visualRemainder, shouldHideFinal } = assistantStream.finalize(content);
    assistantSegmentActive = false;
    set((state) => {
      const duration =
        state.runtime.turnStartedAt === null
          ? null
          : Math.max(0, Date.now() - state.runtime.turnStartedAt);
      const turns = assistantCompletionTurns(historySequence, {
        content,
        visualRemainder,
        shouldHideFinal,
        durationMs: duration,
      });
      return {
        history: [...state.history, ...turns],
        streamBuffer: "",
        runningTools: [],
        toolCallGeneration: null,
        runtime: idleRuntime(),
      };
    });
    flushSafeBoundaryOperations();
  },

  logToolRound: (calls) => {
    // Same commit-before-interrupting rule as logSystem: the text that introduced this batch
    // is still the transient tail, and it was written before the header.
    const tail = assistantStream.drain();
    assistantSegmentActive = false;
    set((state) => ({
      history: [
        ...state.history,
        ...(tail.length > 0 ? [assistantStreamTurn(historySequence, tail)] : []),
        toolRoundTurn(historySequence, calls),
      ],
      streamBuffer: "",
    }));
    flushSafeBoundaryOperations();
  },

  logTool: (block: ToolBlock) => {
    assistantStream.flush();
    if (block.id !== undefined) {
      runningToolOutput.discard(block.id);
    }
    set((state) => {
      // The block replaces the live view, so this tool's rows leave the window
      // with it — a stale tail under a number that already scrolled past reads
      // as if the tool were still running.
      const runningTools = finishRunningTool(state.runningTools, block.id);
      const completedTool = toolTurn(
        historySequence,
        block,
        // Without a handle the host never numbered this call, so fall back to
        // the order blocks land in.
        state.toolHistory.length + 1,
      );
      const patch: Partial<OutputState> = {
        history: [...state.history, completedTool],
        toolHistory: [...state.toolHistory, completedTool],
        runningTools,
      };
      const runtime = finishRuntimeToolBatch(state.runtime, runningTools.length > 0);
      if (runtime !== state.runtime) {
        // With the batch drained the agent is on its way back to the model; holding
        // "Running tools" here would keep counting against a tool that already ended.
        patch.runtime = runtime;
      }
      return patch;
    });
    assistantSegmentActive = false;
    flushSafeBoundaryOperations();
  },

  logDiff: (diff) => {
    assistantStream.flush();
    assistantSegmentActive = false;
    set((state) => ({
      history: [...state.history, diffTurn(historySequence, diff)],
    }));
    flushSafeBoundaryOperations();
  },

  logBanner: (banner) =>
    set((state) => ({
      history: [...state.history, bannerTurn(historySequence, banner)],
    })),

  logSystem: (content, options) => {
    // A system line is a notice, not a turn boundary. Some are emitted while a
    // tool is mid-flight — policy changes, `/mode`, `/expand-tool` — so it must
    // not retire the running tools or report the agent idle. The real boundaries
    // (logAssistant, clearStream, clearHistory) still reset both.
    //
    // The stream it interrupts must be committed rather than dropped: text the model
    // wrote before calling a tool is on screen only as the transient tail, and the
    // markdown holdback keeps a whole trailing list or table there — which is the shape
    // "here is what I am about to do" output takes. Discarding it here erased that
    // reasoning from the transcript at every auto-allowed call.
    const tail = assistantStream.drain();
    assistantSegmentActive = false;
    set((state) => ({
      history: [
        ...state.history,
        // Ahead of the notice: this text was written before whatever the notice reports.
        ...(tail.length > 0 ? [assistantStreamTurn(historySequence, tail)] : []),
        systemTurn(historySequence, content, options?.oneLine),
      ],
      streamBuffer: "",
    }));
    flushSafeBoundaryOperations();
  },

  clearStream: () => {
    clearStreamState();
    assistantSegmentActive = false;
    safeBoundaryOperations.clear();
    set({
      streamBuffer: "",
      runningTools: [],
      toolCallGeneration: null,
      runtime: idleRuntime(),
      preparingInput: null,
    });
  },
  clearHistory: () => {
    // Turn ids keep counting: they must stay unique across clearedStaticTurns + history.
    // Ordinals restart because `/expand-tool #N` searches the tool archive, which is now empty.
    historySequence.resetToolOrdinals();
    clearStreamState();
    assistantSegmentActive = false;
    safeBoundaryOperations.clear();
    set((state) => ({
      clearedStaticTurns: [
        ...state.clearedStaticTurns,
        ...state.history.slice(0, state.pendingInput?.historyIndex),
      ],
      history: [],
      pendingInput: null,
      preparingInput: null,
      toolHistory: [],
      streamBuffer: "",
      runningTools: [],
      toolCallGeneration: null,
      runtime: idleRuntime(),
    }));
  },
  setActiveSchedules: (schedules) => set({ activeSchedules: [...schedules] }),

  runAtSafeOutputBoundary: (operation) => {
    if (isAtSafeOutputBoundary()) {
      operation();
      return () => undefined;
    }
    const id = nextSafeBoundaryOperationId++;
    safeBoundaryOperations.set(id, operation);
    return () => {
      safeBoundaryOperations.delete(id);
    };
  },

  hydrateHistory: (items) => {
    clearStreamState();
    assistantSegmentActive = false;
    safeBoundaryOperations.clear();
    const projected = projectTranscriptHistory(items, historySequence);
    const visibleItems = tailTranscriptByInitialTurns(items, RESUME_VISIBLE_TURNS);
    const visibleProjected = projected.slice(projected.length - visibleItems.length);
    set((state) => ({
      history: [...state.history, ...visibleProjected],
      pendingInput: null,
      preparingInput: null,
      toolHistory: [...state.toolHistory, ...projected.filter((turn) => turn.type === "tool")],
      streamBuffer: "",
      runningTools: [],
      toolCallGeneration: null,
      runtime: idleRuntime(),
    }));
  },
}));

/** Clear history/stream for a new CLI session (singleton store). */
export function resetOutputSession(): void {
  historySequence.reset();
  clearStreamState();
  assistantSegmentActive = false;
  safeBoundaryOperations.clear();
  useOutputStore.setState({
    streamBuffer: "",
    runningTools: [],
    toolCallGeneration: null,
    runtime: idleRuntime(),
    history: [],
    toolHistory: [],
    clearedStaticTurns: [],
    pendingInput: null,
    preparingInput: null,
    activeSchedules: [],
  });
}

/**
 * Drop the cleared-turns prefix. Only safe while Ink is unmounted (e.g. before remounting
 * after an external editor): a fresh `<Static>` starts its flushed count at 0, so the prefix
 * would otherwise be re-emitted — and while mounted, shrinking the items array swallows
 * whatever the stale count now points past.
 */
export function pruneClearedStaticTurns(): void {
  useOutputStore.setState({ clearedStaticTurns: [] });
}
