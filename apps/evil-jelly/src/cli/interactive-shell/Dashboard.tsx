/**
 * Ink UI: `<Static>` history + transient view + prompt + working stream.
 */

import {
  Box,
  Text,
  useApp,
  useInput,
  useIsScreenReaderEnabled,
  useStdout,
  useWindowSize,
} from "ink";
import { useEffect, useInsertionEffect, useMemo, useState } from "react";
import type { ActiveSchedulePresentation } from "../../shared/host/presentationBindings";
import { textPromptInput } from "../../shared/model/prompt/promptInput";
import { composerProfileEnabled } from "../../shared/profile/selection";
import { hasActiveInterruptibleTask } from "../../shared/task-interruption/taskStack";
import { AnswerTranscriptOverlay } from "../conversation-display/answer-transcript/AnswerTranscriptOverlay";
import { useAnswerTranscriptStore } from "../conversation-display/answer-transcript/viewStore";
import { AssistantStreamView } from "../conversation-display/assistant-stream/AssistantStreamView";
import { PendingHistory } from "../conversation-display/history/PendingHistory";
import { StaticHistory } from "../conversation-display/history/StaticHistory";
import { RunningToolList } from "../conversation-display/running-tools/RunningToolList";
import { RuntimeStatusLine } from "../conversation-display/runtime-status/RuntimeStatusLine";
import { isRuntimeActive } from "../conversation-display/runtime-status/state";
import { StatusOverlay } from "../conversation-display/session-summary/StatusOverlay";
import { useSessionStatus } from "../conversation-display/session-summary/statusStore";
import { ToolTranscriptOverlay } from "../conversation-display/tool-transcript/ToolTranscriptOverlay";
import { useToolTranscriptViewStore } from "../conversation-display/tool-transcript/viewStore";
import { useOutputStore } from "../conversation-display/useOutputStore";
import { McpManagerPrompt } from "../mcp-manager/McpManagerPrompt";
import { MemoryManagerPrompt } from "../memory-manager/MemoryManagerPrompt";
import { ComposerProfileStatus } from "../message-composer/ComposerProfileStatus";
import { MessageComposer } from "../message-composer/MessageComposer";
import { useComposerSession } from "../message-composer/session/composerSession";
import { ActionMenuPrompt } from "../operator-decision/ActionMenuPrompt";
import { ConfirmPrompt } from "../operator-decision/ConfirmPrompt";
import { DecisionDetail } from "../operator-decision/DecisionDetail";
import { useDecisionStore } from "../operator-decision/decisionStore";
import { TextDecisionPrompt } from "../operator-decision/TextDecisionPrompt";
import { SkillManagerPrompt } from "../skill-manager/SkillManagerPrompt";
import {
  getPendingSubmissions,
  type PendingSubmission,
  subscribePendingSubmissions,
} from "../submission-dispatch/pendingSubmissions";
import { MODE_META, useModeStore } from "../tool-approval/approvalModeStore";
import { saveClipboardImage } from "./clipboard/clipboardImage";
import { copyTextToClipboard } from "./clipboard/clipboardText";
import { handleLocalCommand } from "./interactiveCommandBinding";
import { type CtrlCAbortHandler, useCtrlCAbort } from "./useCtrlCAbort";

const PENDING_SUBMISSION_VISIBLE_ROWS = 3;
const ACTIVE_SCHEDULE_VISIBLE_ROWS = 3;
const TOOL_TAIL_MAX_ROWS = 8;

function truncateOneLine(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) {
    return oneLine;
  }
  if (maxChars <= 3) {
    return oneLine.slice(0, maxChars);
  }
  return `${oneLine.slice(0, maxChars - 3)}...`;
}

function ActiveScheduleStrip({
  schedules,
  columns,
}: {
  schedules: readonly ActiveSchedulePresentation[];
  columns: number;
}) {
  if (schedules.length === 0) return null;

  const visible = schedules.slice(0, ACTIVE_SCHEDULE_VISIBLE_ROWS);
  const hiddenCount = schedules.length - visible.length;
  const labelBudget = Math.max(16, Math.min(80, columns - 44));
  return (
    <Box flexDirection="column" paddingX={1} marginTop={0}>
      {visible.map((item) => {
        const runs = item.maxRuns > 1 ? ` · ${item.firedCount}/${item.maxRuns}` : "";
        return (
          <Box key={item.id}>
            <Text color="yellow">● </Text>
            <Text dimColor>[{item.nextRunTime}] </Text>
            <Text color="cyan">
              {truncateOneLine(`${item.label} (${item.cadence}${runs})`, labelBudget)}{" "}
            </Text>
            <Text color="yellow">scheduled</Text>
          </Box>
        );
      })}
      {hiddenCount > 0 ? <Text dimColor> … +{hiddenCount} more (/schedule)</Text> : null}
    </Box>
  );
}

function ModeBadge({ scheduleCount }: { scheduleCount: number }) {
  const mode = useModeStore((s) => s.mode);
  const meta = MODE_META[mode];
  const used = useSessionStatus((s) => s.context?.used);
  const threshold = useSessionStatus((s) => s.session?.thresholdTokens);
  const pressure = used !== undefined && threshold ? used / threshold : 0;
  const scheduleHint =
    scheduleCount > 0
      ? ` · ${scheduleCount} schedule${scheduleCount === 1 ? "" : "s"} · /schedule`
      : "";
  return (
    <Box paddingX={1}>
      <Text color={meta.color} bold>
        ● {meta.label}
      </Text>
      {used === undefined ? null : (
        <Text
          dimColor={pressure < 0.8}
          color={pressure >= 1 ? "red" : pressure >= 0.8 ? "yellow" : undefined}
        >{` Context ~${used.toLocaleString("en-US")} ·`}</Text>
      )}
      <Text dimColor>
        {" "}
        {meta.hint} · shift+tab or /mode{scheduleHint}
      </Text>
    </Box>
  );
}

function PendingSubmissionList({
  items,
  columns,
}: {
  items: PendingSubmission[];
  columns: number;
}) {
  if (items.length === 0) return null;

  const visible = items.slice(0, PENDING_SUBMISSION_VISIBLE_ROWS);
  const hiddenCount = items.length - visible.length;
  const textBudget = Math.max(20, Math.min(120, columns - 24));
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text dimColor>Queued ({items.length})</Text>
      {visible.map((item) => {
        const attachmentSuffix =
          item.kind === "steer" && item.attachmentCount > 0
            ? ` [+${item.attachmentCount} attachment(s)]`
            : "";
        const label = item.kind === "steer" ? "Steer" : "Command";
        return (
          <Box key={item.id}>
            <Text color={item.kind === "steer" ? "yellow" : "cyan"}>
              {item.kind === "steer" ? "~ " : "› "}
            </Text>
            <Text dimColor wrap="truncate-end">
              {truncateOneLine(`${label}: ${item.text}${attachmentSuffix}`, textBudget)}
            </Text>
          </Box>
        );
      })}
      {hiddenCount > 0 ? <Text dimColor>... +{hiddenCount} more</Text> : null}
    </Box>
  );
}

export interface DashboardProps {
  onCtrlCAbort: CtrlCAbortHandler;
  clearInk: () => void;
}

export function Dashboard({ onCtrlCAbort, clearInk }: DashboardProps) {
  const { columns, rows } = useWindowSize();
  const history = useOutputStore((s) => s.history);
  const pendingInput = useOutputStore((s) => s.pendingInput);
  const preparingInput = useOutputStore((s) => s.preparingInput);
  const clearedStaticTurns = useOutputStore((s) => s.clearedStaticTurns);
  const streamBuffer = useOutputStore((s) => s.streamBuffer);
  const runningTools = useOutputStore((s) => s.runningTools);
  const activeSchedules = useOutputStore((s) => s.activeSchedules);
  const phase = useOutputStore((s) => s.runtime.phase);

  const transcriptRequested = useToolTranscriptViewStore((s) => s.transcriptOpen);
  const openTranscript = useToolTranscriptViewStore((s) => s.openTranscript);
  const view = useDecisionStore((state) => state.view);
  const decision = useDecisionStore((state) => state.decision);
  const transcriptOpen = transcriptRequested && decision.type === "idle";
  const answerRequested = useAnswerTranscriptStore((state) => state.open);
  const answerOpen = answerRequested && !transcriptOpen && decision.type === "idle";
  const statusRequested = useSessionStatus((s) => s.open);
  const statusOpen = statusRequested && !transcriptOpen && !answerOpen && decision.type === "idle";
  const overlayOpen = transcriptOpen || answerOpen || statusOpen;
  const { setAlternateScreen } = useApp();
  // Switch before Ink's resetAfterCommit paints the new tree. A layout/effect switch
  // would first paint the reader into primary scrollback (or the prompt into alt).
  // Ink owns restoration on unmount, including errors and external-process suspension.
  useInsertionEffect(() => {
    setAlternateScreen(overlayOpen);
  }, [overlayOpen, setAlternateScreen]);
  const submitChoice = useDecisionStore((state) => state.submitChoice);
  const cancelChoice = useDecisionStore((state) => state.cancelChoice);
  const submitManager = useDecisionStore((state) => state.submitManager);
  const [pendingSubmissions, setPendingSubmissions] = useState<PendingSubmission[]>(() =>
    getPendingSubmissions(),
  );

  // Static cannot reflow committed lines. Remount only history once the primary
  // width settles; keep the composer live and replace old scrollback on replay.
  const { stdout, write } = useStdout();
  const screenReader = useIsScreenReaderEnabled();
  const [replay, setReplay] = useState({ columns, skip: clearedStaticTurns.length });
  useEffect(() => {
    if (overlayOpen || screenReader || !stdout.isTTY || columns === replay.columns) return;
    const timer = setTimeout(() => {
      // Forget Ink's static backlog before purging the terminal's copy. Use
      // Ink's writer so the live frame is restored even with empty history.
      clearInk();
      write("\u001b[r\u001b[0m\u001b[H\u001b[2J\u001b[3J\u001b[H");
      setReplay({ columns, skip: clearedStaticTurns.length });
    }, 75);
    return () => clearTimeout(timer);
  }, [
    columns,
    replay.columns,
    overlayOpen,
    screenReader,
    stdout,
    write,
    clearInk,
    clearedStaticTurns.length,
  ]);

  // Ink's <Static> counts flushed items in instance state, so its items array must only grow
  // while mounted. `/clear` moves wiped turns into clearedStaticTurns (an already-flushed
  // prefix) instead of shrinking, so the post-clear banner/summary still get flushed; the
  // visible wipe is clearScreen's job.
  const { staticTurns, pendingTurns } = useMemo(() => {
    const committed = pendingInput ? history.slice(0, pendingInput.historyIndex) : history;
    return {
      staticTurns:
        clearedStaticTurns.length === replay.skip
          ? committed
          : [...clearedStaticTurns.slice(replay.skip), ...committed],
      pendingTurns: pendingInput ? history.slice(pendingInput.historyIndex) : [],
    };
  }, [clearedStaticTurns, history, pendingInput, replay.skip]);
  // Keep the shared tool tail modest; the parent layout also bounds the complete
  // dynamic frame, including tool headlines, approvals, and prompt chrome.
  const toolTailRows = Math.max(0, Math.min(TOOL_TAIL_MAX_ROWS, Math.floor(rows / 4)));
  const isAgentWorking = isRuntimeActive(phase, streamBuffer);
  const canShowLinePrompt = decision.type === "idle";
  // Bound the very first frame in Yoga, not a later React commit after measuring it.
  // Leave one terminal row for log-update's trailing newline. The composer/decision
  // has priority; refreshable tool/context and stream regions shrink around it.
  const frameRows = Math.max(1, rows - 1);
  const gapRows = rows >= 10 ? 1 : 0;
  useCtrlCAbort(onCtrlCAbort);

  useEffect(() => subscribePendingSubmissions(setPendingSubmissions), []);

  // Decisions take priority over readers; otherwise an approval can become invisible.
  useEffect(() => {
    if (decision.type !== "idle") {
      useSessionStatus.setState({ open: false });
      useAnswerTranscriptStore.getState().closeTranscript();
      useToolTranscriptViewStore.getState().closeTranscript();
    }
  }, [decision.type]);

  useInput((input, key) => {
    if (overlayOpen || decision.type !== "idle" || !key.ctrl) return;
    if (input === "o") openTranscript();
    if (input === "t") useAnswerTranscriptStore.getState().openTranscript();
  });

  // Keep Static and the composer mounted across buffer switches. StaticHistory pauses
  // primary-screen commits while a reader owns the alternate screen, then flushes only
  // the new suffix on return. Agent execution and transcript archives keep updating.
  return (
    <>
      <StaticHistory
        key={replay.columns}
        turns={staticTurns}
        columns={columns}
        paused={overlayOpen}
      />

      {statusOpen ? (
        <StatusOverlay approvalMode={MODE_META[useModeStore.getState().mode].label} />
      ) : null}
      {transcriptOpen ? <ToolTranscriptOverlay /> : null}
      {answerOpen ? <AnswerTranscriptOverlay copyText={copyTextToClipboard} /> : null}
      <Box
        flexDirection="column"
        display={overlayOpen ? "none" : "flex"}
        maxHeight={frameRows}
        overflow="hidden"
        justifyContent="flex-end"
      >
        <Box
          flexDirection="column"
          marginTop={gapRows}
          marginBottom={gapRows}
          flexShrink={1}
          minHeight={0}
          overflow="hidden"
          justifyContent="flex-end"
        >
          <Box flexDirection="column" flexShrink={1} minHeight={0} overflow="hidden">
            {/* Stay refreshable until retention/withdrawal, but fold explicitly instead of
                cropping the complete history suffix from the top. */}
            {pendingTurns.length > 0 || preparingInput ? (
              <PendingHistory
                turns={pendingTurns}
                preparingInput={preparingInput}
                columns={columns}
                maxRows={Math.floor(rows / 3)}
              />
            ) : null}
            {runningTools.length > 0 ? (
              <RunningToolList tools={runningTools} maxTailRows={toolTailRows} />
            ) : null}
          </Box>
          <AssistantStreamView
            text={streamBuffer}
            columns={columns}
            maxRows={frameRows}
            visible={isAgentWorking}
          />
          <Box flexDirection="column" flexShrink={0}>
            <DecisionDetail view={view} columns={columns} />
            <Box marginTop={1}>
              <RuntimeStatusLine />
            </Box>
            {decision.type === "manager" ? (
              decision.manager.kind === "mcp" ? (
                <McpManagerPrompt
                  request={decision.manager.request}
                  onAction={(action) => submitManager({ kind: "mcp", action })}
                  copyText={copyTextToClipboard}
                />
              ) : decision.manager.kind === "memory" ? (
                <MemoryManagerPrompt
                  request={decision.manager.request}
                  onAction={(action) => submitManager({ kind: "memory", action })}
                />
              ) : (
                <SkillManagerPrompt
                  request={decision.manager.request}
                  onAction={(action) => submitManager({ kind: "skill", action })}
                />
              )
            ) : decision.type === "confirm" ? (
              <ConfirmPrompt message={decision.message} defaultYes={decision.defaultYes} />
            ) : decision.type === "choice" ? (
              <ActionMenuPrompt
                message={decision.message}
                options={decision.options}
                onSelect={submitChoice}
                onCancel={decision.cancelable ? cancelChoice : undefined}
              />
            ) : decision.type === "text" ? (
              <TextDecisionPrompt label={decision.label} />
            ) : canShowLinePrompt ? (
              <Box flexDirection="column">
                <Box
                  flexDirection="column"
                  borderStyle="single"
                  borderColor="gray"
                  borderTop={false}
                  borderLeft={false}
                  borderRight={false}
                  paddingX={1}
                >
                  <PendingSubmissionList items={pendingSubmissions} columns={columns} />
                  {isAgentWorking ? <Text dimColor> · /stop or Esc to interrupt</Text> : null}
                  <MessageComposer
                    columns={Math.max(1, columns - 2)}
                    active={!overlayOpen}
                    label=""
                    isAgentRunning={isAgentWorking}
                    hasInterruptibleTask={hasActiveInterruptibleTask}
                    onInterrupt={() =>
                      useComposerSession.getState().submitLine(textPromptInput("/stop"))
                    }
                    onCycleMode={() => useModeStore.getState().cycleMode()}
                    onCommand={handleLocalCommand}
                    onNotice={(message) => useOutputStore.getState().logSystem(message)}
                    readClipboardImage={saveClipboardImage}
                  />
                </Box>
                {composerProfileEnabled() ? <ComposerProfileStatus /> : null}
                <ActiveScheduleStrip schedules={activeSchedules} columns={columns} />
                <ModeBadge scheduleCount={activeSchedules.length} />
              </Box>
            ) : null}
          </Box>
        </Box>
      </Box>
    </>
  );
}
