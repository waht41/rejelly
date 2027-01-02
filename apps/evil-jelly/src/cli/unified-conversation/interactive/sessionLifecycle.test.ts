import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AbortError,
  augmentModel,
  type Message,
  type ModelAdapter,
  ModelCallError,
  type StreamEvent,
} from "@rejelly/core";
import { isInstructionMessage } from "@rejelly/core/policy";
import { createMockModel } from "@rejelly/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordInitialTextInput } from "../../../domains/session/__tests__/sessionTestInput";
import {
  readSessionEvents,
  resolveV3SessionPath,
} from "../../../domains/session/journal/sessionJsonlStore";
import { isKnownSessionEvent } from "../../../domains/session/model/sessionEvents";
import { openSessionRecorder } from "../../../domains/session/recorder/sessionRecorder";
import { resumeSession } from "../../../domains/session/repository/sessionStore";
import * as commandExecution from "../../../domains/workspace/execute/executeShellCommand";
import * as commandOutput from "../../../domains/workspace/execute/output";
import { isCompactionBridgeMessage } from "../../../shared/conversation/compactionMessages";
import {
  getAgentScratchDir,
  getProjectTempRoot,
  setWorkspaceRoot,
} from "../../../shared/fs-policy/workspace-context";
import type { EvilJellyBindings } from "../../../shared/host/bindings";
import { messageContentToText } from "../../../shared/model/message/content";
import { projectFrozenUserInputMessage } from "../../../shared/model/prompt/frozenUserInput";
import { textPromptInput } from "../../../shared/model/prompt/promptInput";
import type { TranscriptItem, TranscriptTurnUpdate } from "../../../shared/session/transcript";
import {
  interruptActiveTask,
  resetInterruptibleTaskStack,
} from "../../../shared/task-interruption/taskStack";
import { buildAnswerTranscript } from "../../conversation-display/answer-transcript/projection";
import {
  createStatusBindings,
  useSessionStatus,
} from "../../conversation-display/session-summary/statusStore";
import { withRetry } from "../../model-composition/withRetry";
import { buildSessionResumeSeed } from "./resume";
import { createInteractiveRunControl } from "./runControl";
import { runEvilJellyHost } from "./runSegment";

const originalAutoCompactTokens = process.env.OPENAI_AUTO_COMPACT_TOKENS;
const originalAutoCompactRatio = process.env.OPENAI_AUTO_COMPACT_RATIO;
const originalContextWindow = process.env.OPENAI_CONTEXT_WINDOW;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

type MemoryInput = Awaited<ReturnType<EvilJellyBindings["getInput"]>>;

function createMemoryBindings(inputs: Array<string | MemoryInput>): EvilJellyBindings {
  const queue = [...inputs];
  return {
    getInput: async () => {
      const input = queue.shift() ?? "/exit";
      return typeof input === "string" ? textPromptInput(input) : input;
    },
    printOut: () => undefined,
    logUserMessage: () => undefined,
    logAssistantMessage: () => undefined,
    logSystemEvent: () => undefined,
    logToolBlock: () => undefined,
    confirmTool: async () => ({ action: "accept" }),
    requestChoice: async ({ options }) => options[0]?.value ?? "",
    getAgentMode: () => "auto",
  };
}

function scratchPaths(model: ReturnType<typeof createMockModel>): string[] {
  return model.calls.all().map(({ messages }) => {
    const instruction = messages
      .filter(isInstructionMessage)
      .map((message) => messageContentToText(message.content))
      .join("\n");
    const match = /^Agent Scratch Dir: (.+)$/m.exec(instruction);
    if (!match?.[1]) throw new Error("Model request is missing its scratch directory.");
    return match[1];
  });
}

describe("non-TTY session lifecycle", () => {
  let tmpDir: string;
  let sessionsRoot: string;
  let blobRoot: string;
  let workspaceRoot: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "evil-session-lifecycle-"));
    sessionsRoot = path.join(tmpDir, "sessions");
    blobRoot = path.join(tmpDir, "blobs");
    workspaceRoot = path.join(tmpDir, "workspace");
    await fs.mkdir(workspaceRoot);
    await fs.writeFile(path.join(workspaceRoot, "README.md"), "fixture workspace\n", "utf8");
    setWorkspaceRoot(workspaceRoot);
    delete process.env.OPENAI_AUTO_COMPACT_TOKENS;
    delete process.env.OPENAI_AUTO_COMPACT_RATIO;
    delete process.env.OPENAI_CONTEXT_WINDOW;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    restoreEnv("OPENAI_AUTO_COMPACT_TOKENS", originalAutoCompactTokens);
    restoreEnv("OPENAI_AUTO_COMPACT_RATIO", originalAutoCompactRatio);
    restoreEnv("OPENAI_CONTEXT_WINDOW", originalContextWindow);
    setWorkspaceRoot(process.cwd());
    resetInterruptibleTaskStack("test cleanup");
    await fs.rm(getProjectTempRoot(workspaceRoot), { recursive: true, force: true });
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.each([
    { name: "exits immediately", inputs: ["/exit"] },
    { name: "only checks status", inputs: ["/status", "/exit"] },
  ])("does not create an empty session when it $name", async ({ inputs }) => {
    const model = createMockModel();
    await runEvilJellyHost(createMemoryBindings(inputs), {
      runControl: createInteractiveRunControl(),
      model: model.adapter,
      sessionId: "untouched",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(model.calls.count()).toBe(0);
    await expect(
      fs.access(resolveV3SessionPath(workspaceRoot, "untouched", { sessionsRoot })),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(getProjectTempRoot(workspaceRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it.each([
    false,
    true,
  ])("isolates scratch across conversations and keeps it stable across turns (durable=%s)", async (durable) => {
    const legacyFile = path.join(workspaceRoot, ".evil-jelly", "tmp", "keep.txt");
    await fs.mkdir(path.dirname(legacyFile), { recursive: true });
    await fs.writeFile(legacyFile, "existing scratch");
    const model = createMockModel();
    model.sequence([
      { type: "text", content: "First reply." },
      { type: "text", content: "Second reply." },
    ]);
    const options = durable
      ? {
          sessionId: "scratch-first",
          sessionStartMode: "new" as const,
          session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
        }
      : {};
    await runEvilJellyHost(createMemoryBindings(["First task", "Second task", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model: model.adapter,
      ...options,
    });

    const paths = scratchPaths(model);
    expect(paths).toHaveLength(2);
    const directory = paths[0]!;
    expect(paths[1]).toBe(directory);
    expect(path.isAbsolute(directory)).toBe(true);
    expect(path.dirname(path.dirname(directory))).toBe(
      path.join(getProjectTempRoot(workspaceRoot), "sessions"),
    );
    expect(path.basename(directory)).toBe("scratch");
    await expect(fs.access(directory)).rejects.toMatchObject({ code: "ENOENT" });
    if (durable) {
      expect(directory).toBe(getAgentScratchDir("scratch-first", workspaceRoot));
    } else {
      expect(path.basename(path.dirname(directory))).toMatch(/^[a-f0-9]{16}$/);
    }
    expect(await fs.readFile(legacyFile, "utf8")).toBe("existing scratch");

    const nextModel = createMockModel();
    nextModel.sequence([{ type: "text", content: "New conversation." }]);
    await runEvilJellyHost(createMemoryBindings(["New task", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model: nextModel.adapter,
      ...options,
      ...(durable ? { sessionId: "scratch-second" } : {}),
    });
    const nextDirectory = scratchPaths(nextModel)[0]!;
    expect(nextDirectory).not.toBe(directory);
    await expect(fs.access(nextDirectory)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("separates live context, latest turn and manual compression usage", async () => {
    const model = createMockModel();
    model.sequence([
      {
        type: "tool_calls",
        calls: [{ id: "list", name: "list_directory", arguments: { dirPath: "." } }],
        usage: { promptTokens: 10000, completionTokens: 10, totalTokens: 10010 },
      },
      {
        type: "text",
        content: "Done",
        usage: {
          promptTokens: 12345,
          completionTokens: 8,
          totalTokens: 12353,
          details: { reasoningTokens: 7 },
        },
      },
      {
        type: "text",
        content: "Summary",
        usage: { promptTokens: 13000, completionTokens: 2, totalTokens: 13002 },
      },
    ]);
    const bindings = createMemoryBindings(["Inspect", "/status", "/compress", "/exit"]);
    const status = createStatusBindings({ version: "test", profile: "test", review: false });
    bindings.status = status;
    const opened: ReturnType<typeof useSessionStatus.getState>[] = [];
    const unsubscribe = useSessionStatus.subscribe((state, previous) => {
      if (state.open && !previous.open) opened.push(state);
    });
    try {
      await runEvilJellyHost(bindings, {
        runControl: createInteractiveRunControl(),
        model: model.adapter,
        isolateSessionState: true,
      });
      const context = opened[0]!.context!;
      expect(context.used).toBe(12346);
      expect(context.task.get("Tool calls")).toBeGreaterThan(0);
      expect(context.task.get("Assistant")).toBeGreaterThan(0);
      expect(context.baseTokens + context.taskTokens + context.unattributed).toBe(context.used);
      expect(opened[0]?.context?.results.get("list_directory")).toBeGreaterThan(0);
      expect(opened[0]?.context?.schemas?.has("read_file")).toBe(true);
      const state = useSessionStatus.getState();
      expect(state.turn).toMatchObject({ callCount: 2, promptTokens: 22345, reasoningTokens: 7 });
      expect(state.last?.promptTokens).toBe(13000);
      expect(state.session?.budget.promptTokens).toBe(35345);
      expect(state.compactions).toBe(1);
      expect(state.context?.task.has("Summary")).toBe(true);
      expect(state.context?.results.size).toBe(0);
    } finally {
      unsubscribe();
      status.reset("cleanup");
    }
  });

  it("persists a tool turn, manual compaction, resume, and a continued turn", async () => {
    const firstModel = createMockModel();
    firstModel.sequence([
      {
        type: "tool_calls",
        calls: [
          {
            id: "list-call",
            name: "list_directory",
            arguments: { dirPath: ".", depth: 1 },
          },
        ],
        usage: {
          promptTokens: 10,
          completionTokens: 2,
          totalTokens: 12,
          details: { cacheReadTokens: 1 },
        },
      },
      {
        type: "text",
        content: "The workspace contains a README.",
        usage: {
          promptTokens: 15,
          completionTokens: 3,
          totalTokens: 18,
          details: { cacheReadTokens: 2 },
        },
      },
      {
        type: "text",
        content: "Inspected the workspace and found README.md.",
        usage: {
          promptTokens: 20,
          completionTokens: 4,
          totalTokens: 24,
          details: { cacheReadTokens: 3 },
        },
      },
    ]);

    const firstRunBindings = createMemoryBindings([
      "Inspect the workspace",
      "/compress",
      "/status",
      "/exit",
    ]);
    const transcriptUpdates: TranscriptTurnUpdate[] = [];
    firstRunBindings.onTranscriptTurn = (update) => transcriptUpdates.push(update);
    const firstRunSystemEvents: string[] = [];
    firstRunBindings.logSystemEvent = (message) => firstRunSystemEvents.push(message);
    await runEvilJellyHost(firstRunBindings, {
      runControl: createInteractiveRunControl(),
      model: firstModel.adapter,
      sessionId: "lifecycle",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(firstRunSystemEvents.join("\n")).toContain("Context window (approx): not measured yet");
    expect(firstRunSystemEvents).toContain("Session compressed: 4 messages → 2 messages.\n");

    const firstResume = await resumeSession(workspaceRoot, "lifecycle", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(firstResume).toBeDefined();
    const resumedAnswer = buildAnswerTranscript(firstResume?.transcript ?? [])[0];
    expect(transcriptUpdates.at(-1)).toEqual({
      turnId: resumedAnswer?.id,
      answer: resumedAnswer?.answer,
      status: "completed",
    });
    expect(resumedAnswer?.prompt).toBe("Inspect the workspace");
    expect(transcriptUpdates.find((update) => update.prompt)).toMatchObject({
      prompt: resumedAnswer?.prompt,
      promptSummary: resumedAnswer?.promptSummary,
    });

    const secondModel = createMockModel();
    secondModel.sequence([
      {
        type: "text",
        content: "The resumed session continued successfully.",
        usage: {
          promptTokens: 30,
          completionTokens: 5,
          totalTokens: 35,
          details: { cacheReadTokens: 4 },
        },
      },
    ]);

    const resumedBindings = createMemoryBindings([
      "/status",
      "Continue from the inspection",
      "/exit",
    ]);
    const status = createStatusBindings({ version: "test", profile: "test", review: false });
    resumedBindings.status = status;
    const opened: ReturnType<typeof useSessionStatus.getState>[] = [];
    const unsubscribe = useSessionStatus.subscribe((state, previous) => {
      if (state.open && !previous.open) opened.push(state);
    });
    try {
      await runEvilJellyHost(resumedBindings, {
        runControl: createInteractiveRunControl(),
        model: secondModel.adapter,
        sessionId: "lifecycle",
        sessionStartMode: "resumed",
        seedContext: firstResume?.messages,
        seedBudget: firstResume?.meta.budget,
        seedRecentUsage: buildSessionResumeSeed(firstResume!).recentUsage,
        session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
      });
      const restored = opened[0]!.context!;
      expect(restored.schemas?.has("read_file")).toBe(true);
      expect(restored.base.get("System")).toBeGreaterThan(0);
      expect(restored.base.get("Tool definitions")).toBeGreaterThan(0);
      expect(restored.task.get("Summary")).toBeGreaterThan(0);
      expect(secondModel.calls.count()).toBe(1);
      expect(opened[0]?.last).toMatchObject({ promptTokens: 20, totalTokens: 24, callCount: 1 });
      expect(opened[0]?.turn).toMatchObject({
        promptTokens: 25,
        totalTokens: 30,
        cacheReadTokens: 3,
        callCount: 2,
      });
      expect(opened[0]?.session?.budget.totalTokens).toBe(54);
      expect(useSessionStatus.getState().turn?.totalTokens).toBe(35);
    } finally {
      unsubscribe();
      status.reset("cleanup");
    }

    const finalResume = await resumeSession(workspaceRoot, "lifecycle", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(finalResume?.meta).toMatchObject({
      id: "lifecycle",
      title: "Inspect the workspace",
      turns: 2,
      budget: {
        totalTokens: 89,
        promptTokens: 75,
        completionTokens: 14,
        cacheReadTokens: 10,
        callCount: 4,
        lastContextTokens: 30,
        lastCacheReadTokens: 4,
      },
    });

    const transcript = finalResume?.transcript ?? [];
    expect(
      transcript.flatMap((item) =>
        item.type === "user" && item.inputKind === "initial" ? [item.content] : [],
      ),
    ).toEqual(["Inspect the workspace", "Continue from the inspection"]);
    expect(transcript).toContainEqual(
      expect.objectContaining({
        type: "tool",
        toolCallId: "list-call",
        toolName: "list_directory",
        ok: true,
      }),
    );
    expect(transcript).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        content: "The resumed session continued successfully.",
      }),
    );
    expect(
      transcript.some(
        (item) =>
          "content" in item && item.content.includes("Inspected the workspace and found README"),
      ),
    ).toBe(false);

    expect(
      secondModel.calls
        .first()
        ?.messages.some(
          (message) =>
            message.content !== null &&
            messageContentToText(message.content).includes(
              "Inspected the workspace and found README.md.",
            ),
        ),
    ).toBe(true);

    const expectedScratch = getAgentScratchDir("lifecycle", workspaceRoot);
    expect(new Set(scratchPaths(firstModel))).toEqual(new Set([expectedScratch]));
    expect(scratchPaths(secondModel)).toEqual([expectedScratch]);

    const stored = await readSessionEvents(workspaceRoot, "lifecycle", { sessionsRoot });
    expect(stored.meta).toMatchObject({ type: "session_meta", sessionId: "lifecycle" });
    expect(stored.events.slice(0, 2)).toMatchObject([
      { type: "run_segment_started", kind: "created" },
      {
        type: "user_input_recorded",
        inputKind: "initial",
      },
    ]);
    const starts = stored.events.filter((event) => event.type === "run_segment_started");
    expect(starts).toHaveLength(2);
    expect(new Set(starts.map((event) => event.traceId))).toHaveLength(2);
    expect(stored.events.filter((event) => event.type === "run_segment_ended")).toHaveLength(2);
    expect(stored.events.filter((event) => event.type === "turn_completed")).toHaveLength(2);
    expect(stored.events.filter((event) => event.type === "context_compacted")).toMatchObject([
      { trigger: "manual", beforeMessageCount: 4, afterMessageCount: 2 },
    ]);
  });

  it("auto-compacts inside a tool turn while preserving its transcript across resume", async () => {
    process.env.OPENAI_AUTO_COMPACT_TOKENS = "1";
    const model = createMockModel();
    model.sequence([
      {
        type: "tool_calls",
        calls: [
          {
            id: "list-call-1",
            name: "list_directory",
            arguments: { dirPath: ".", depth: 1 },
          },
          {
            id: "list-call-2",
            name: "list_directory",
            arguments: { dirPath: ".", depth: 1 },
          },
        ],
        usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
      },
      {
        type: "text",
        content: "Both directory checks found README.md; continue with the live request.",
        usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
      },
      {
        type: "text",
        content: "Both workspace checks completed after automatic compaction.",
        usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
      },
    ]);

    await runEvilJellyHost(createMemoryBindings(["Check the workspace twice", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model: model.adapter,
      sessionId: "auto-compact",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    const resumed = await resumeSession(workspaceRoot, "auto-compact", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(resumed?.meta).toMatchObject({
      title: "Check the workspace twice",
      turns: 1,
      budget: {
        totalTokens: 51,
        promptTokens: 42,
        completionTokens: 9,
        callCount: 3,
        lastContextTokens: 12,
      },
    });

    const activeContext = resumed?.messages ?? [];
    expect(activeContext.some(isCompactionBridgeMessage)).toBe(true);
    expect(activeContext.some((message) => message.role === "tool")).toBe(false);
    expect(
      activeContext.some(
        (message) =>
          message.role === "assistant" &&
          message.content !== null &&
          messageContentToText(message.content) ===
            "Both workspace checks completed after automatic compaction.",
      ),
    ).toBe(true);

    const transcript = resumed?.transcript ?? [];
    expect(
      transcript.filter((item) => item.type === "tool").map((item) => item.toolCallId),
    ).toEqual(["list-call-1", "list-call-2"]);
    expect(transcript).toContainEqual(
      expect.objectContaining({
        type: "assistant",
        content: "Both workspace checks completed after automatic compaction.",
      }),
    );
    expect(
      transcript.some(
        (item) =>
          "content" in item &&
          item.content.includes("Both directory checks found README.md; continue"),
      ),
    ).toBe(false);

    const stored = await readSessionEvents(workspaceRoot, "auto-compact", { sessionsRoot });
    const compact = stored.events.find(
      (event) => isKnownSessionEvent(event) && event.type === "context_compacted",
    );
    const initialUser = stored.events.find(
      (event) =>
        isKnownSessionEvent(event) &&
        event.type === "user_input_recorded" &&
        event.inputKind === "initial",
    );
    const completed = stored.events.find(
      (event) => isKnownSessionEvent(event) && event.type === "turn_completed",
    );
    expect(compact).toMatchObject({
      trigger: "auto",
      activeTurnId: initialUser?.turnId,
    });
    expect(completed?.turnId).toBe(initialUser?.turnId);
    expect(compact?.seq).toBeLessThan(completed?.seq ?? 0);
  });

  it.each([
    { code: "timeout", nextInput: "New task", persistence: true, partialOutput: true },
    { code: "server_error", nextInput: "/continue", persistence: false, partialOutput: true },
    { code: "timeout", nextInput: "/continue", persistence: false, partialOutput: false },
    { code: "context_length", nextInput: "New task", persistence: false, partialOutput: false },
  ] as const)("retains automatic compaction across model failure ($code, next=$nextInput, partial=$partialOutput)", async ({
    code,
    nextInput,
    persistence,
    partialOutput,
  }) => {
    process.env.OPENAI_AUTO_COMPACT_TOKENS = "1";
    const calls: Message[][] = [];
    const oldAnswer = "Verbose assistant history that automatic compaction must discard.";
    const summary = "Both directory checks found README.md; continue from this checkpoint.";
    const partial = "Unfinished streamed answer before the model failed.";
    const adapter: ModelAdapter = {
      id: "auto-compact-failure-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        switch (calls.length) {
          case 1:
            yield { type: "text", content: oldAnswer };
            return;
          case 2:
            // Two tool results cross the loop's minimum-delta gate for automatic compaction.
            for (const index of [0, 1]) {
              yield {
                type: "tool_call",
                toolCall: {
                  index,
                  id: `tool-before-auto-compaction-${index}`,
                  name: "list_directory",
                  arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
                },
              };
            }
            return;
          case 3:
            yield { type: "text", content: summary };
            return;
          case 4:
            if (partialOutput) yield { type: "text", content: partial };
            throw new ModelCallError("model failed after automatic compaction", {
              modelId: "auto-compact-failure-model",
              code,
            });
          default:
            yield { type: "text", content: "Finished using the automatic checkpoint." };
        }
      },
    };
    await runEvilJellyHost(
      createMemoryBindings(["Earlier task", "Inspect before failure", nextInput, "/exit"]),
      {
        runControl: createInteractiveRunControl(),
        model: augmentModel(adapter, [withRetry({ maxAttempts: 1, connectionRetry: "bounded" })]),
        ...(persistence
          ? {
              sessionId: "auto-compact-failure",
              sessionStartMode: "new" as const,
              session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
            }
          : {}),
      },
    );

    expect(calls).toHaveLength(5);
    // Both the failed request and the next task/retry must use the checkpoint, never the old
    // assistant/tool history or the uncommitted partial answer. No tool is executed again.
    for (const request of calls.slice(3)) {
      expect(request.some(isCompactionBridgeMessage)).toBe(true);
      expect(
        request.some((message) => messageContentToText(message.content).includes(summary)),
      ).toBe(true);
      expect(request.some((message) => message.role === "tool")).toBe(false);
      expect(
        request.some((message) =>
          [oldAnswer, partial].includes(messageContentToText(message.content)),
        ),
      ).toBe(false);
    }

    if (!persistence) return;
    const stored = await readSessionEvents(workspaceRoot, "auto-compact-failure", { sessionsRoot });
    expect(stored.events.filter((event) => event.type === "context_compacted")).toMatchObject([
      { trigger: "auto" },
    ]);
    const record = await resumeSession(workspaceRoot, "auto-compact-failure", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.recovery).toBeUndefined();
    expect(record?.messages.some(isCompactionBridgeMessage)).toBe(true);
    expect(record?.messages.some((message) => message.role === "tool")).toBe(false);
    expect(record?.transcript?.filter((item) => item.type === "tool")).toHaveLength(2);
    expect(
      record?.transcript?.some(
        (item) => item.type === "assistant" && item.content.includes(partial),
      ),
    ).toBe(false);
  });

  it("returns to the interactive router and continues from a task error", async () => {
    const systemEvents: string[] = [];
    const assistantMessages: string[] = [];
    const modelCalls: Message[][] = [];
    const bindings = createMemoryBindings(["Fail this turn", "/continue", "/continue", "/exit"]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    bindings.logAssistantMessage = (message) => assistantMessages.push(message);
    let callIndex = 0;
    const adapter: ModelAdapter = {
      id: "recoverable-error-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        modelCalls.push(messages.map((message) => ({ ...message })));
        if (callIndex++ === 0) {
          throw new ModelCallError("provider unavailable", {
            modelId: "recoverable-error-model",
            code: "timeout",
          });
        }
        yield { type: "text", content: "Recovered on the next turn." };
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);

    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "recoverable-error",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(callIndex).toBe(2);
    expect(systemEvents).toContain(
      "\n[System] Current task failed: provider unavailable. Returning to router. Use /continue to continue the task.\n",
    );
    expect(systemEvents).toContain("Retrying the previous model request…\n");
    const continuedCall = modelCalls[1] ?? [];
    expect(
      continuedCall.some(
        (message) =>
          message.role === "user" && messageContentToText(message.content) === "Fail this turn",
      ),
    ).toBe(true);
    expect(
      continuedCall.some(
        (message) =>
          message.role === "assistant" &&
          messageContentToText(message.content).includes("Task failed before completion"),
      ),
    ).toBe(false);
    expect(
      continuedCall.some((message) =>
        messageContentToText(message.content).includes("Continue the previous task"),
      ),
    ).toBe(false);
    expect(
      continuedCall.some((message) =>
        messageContentToText(message.content).includes("provider unavailable"),
      ),
    ).toBe(false);
    expect(assistantMessages).toContain("Recovered on the next turn.");
    expect(systemEvents).toContain("No failed or interrupted task is available to continue.\n");

    const stored = await readSessionEvents(workspaceRoot, "recoverable-error", { sessionsRoot });
    expect(
      stored.events.filter(
        (event) => isKnownSessionEvent(event) && event.type === "user_input_recorded",
      ),
    ).toHaveLength(1);
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(["completed"]);
  });

  it.each([
    ["pre-output", true],
    ["pre-output", false],
    ["partial-output", true],
    ["partial-output", false],
    ["post-tool-pre-output", true],
    ["post-tool-pre-output", false],
    ["post-tool", true],
    ["post-tool", false],
  ] as const)("keeps unknown model failures in the router (%s, persistence=%s)", async (mode, persistence) => {
    const systemEvents: string[] = [];
    const calls: Message[][] = [];
    const bindings = createMemoryBindings([
      "Inspect before unknown failure",
      "/status",
      "/continue",
      "Follow up",
      "/continue",
      "/exit",
    ]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    const transcriptUpdates: TranscriptTurnUpdate[] = [];
    bindings.onTranscriptTurn = (update) => transcriptUpdates.push(update);
    const hasTool = mode === "post-tool" || mode === "post-tool-pre-output";
    const safeRetry = mode === "pre-output" || mode === "post-tool-pre-output";
    const failure = safeRetry
      ? "400 unknown provider for model gpt-6.1-sol"
      : "stream disconnected before response.completed";
    const partial = "Partial reply before disconnect.";
    const adapter: ModelAdapter = {
      id: "unknown-failure-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        const currentCall = calls.length - 1;
        if (hasTool && currentCall === 0) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "unknown-failure-tool",
              name: "list_directory",
              arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
            },
          };
          return;
        }
        if (currentCall === (hasTool ? 1 : 0)) {
          if (!safeRetry) yield { type: "text", content: partial };
          throw new ModelCallError(failure, {
            modelId: "unknown-failure-model",
            code: "unknown",
          });
        }
        yield { type: "text", content: "Recovered conservatively." };
      },
    };
    // Unknown errors must not consume this automatic retry budget, even before output.
    const model = augmentModel(adapter, [withRetry({ maxAttempts: 3 })]);
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      ...(persistence
        ? {
            sessionId: "unknown-model-failure",
            sessionStartMode: "new" as const,
            session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
          }
        : {}),
    });

    expect(calls).toHaveLength(hasTool ? 4 : 3);
    const startedTurns = transcriptUpdates.filter((update) => update.prompt);
    expect(startedTurns.map((update) => update.prompt)).toEqual([
      "Inspect before unknown failure",
      "Follow up",
    ]);
    expect(transcriptUpdates.some((update) => update.status === "error")).toBe(true);
    expect(transcriptUpdates.filter((update) => update.answer !== undefined)).toEqual(
      startedTurns.map(({ turnId }) => ({
        turnId,
        status: "completed",
        answer: "Recovered conservatively.",
      })),
    );
    expect(new Set(transcriptUpdates.map((update) => update.turnId)).size).toBe(2);
    expect(
      systemEvents.some((message) =>
        message.includes(`Current task failed: ${failure}. Returning to router.`),
      ),
    ).toBe(true);
    expect(systemEvents.some((message) => message.includes("Run failed:"))).toBe(false);
    expect(systemEvents.includes("Retrying the previous model request…\n")).toBe(safeRetry);
    expect(systemEvents).toContain("No failed or interrupted task is available to continue.\n");
    const continuedCall = calls[hasTool ? 2 : 1] ?? [];
    expect(continuedCall).toEqual(calls[hasTool ? 1 : 0]);
    expect(
      continuedCall.some(
        (message) =>
          message.role === "system" &&
          messageContentToText(message.content).includes("Continue the previous task"),
      ),
    ).toBe(false);
    expect(
      continuedCall.some(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("Continue the previous task"),
      ),
    ).toBe(false);
    expect(
      continuedCall.filter(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content) === "Inspect before unknown failure",
      ),
    ).toHaveLength(1);
    for (const call of calls) {
      expect(
        call.some(
          (message) =>
            message.role === "assistant" && messageContentToText(message.content).includes(partial),
        ),
      ).toBe(false);
    }
    if (hasTool) {
      for (const call of calls.slice(1)) {
        expect(
          call.filter(
            (message) => message.role === "tool" && message.tool_call_id === "unknown-failure-tool",
          ),
        ).toHaveLength(1);
      }
    }
    if (!persistence) return;
    const stored = await readSessionEvents(workspaceRoot, "unknown-model-failure", {
      sessionsRoot,
    });
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(safeRetry ? ["completed", "completed"] : ["error", "completed", "completed"]);
    expect(
      stored.events.filter(
        (event) => isKnownSessionEvent(event) && event.type === "user_input_recorded",
      ),
    ).toHaveLength(2);
    const record = await resumeSession(workspaceRoot, "unknown-model-failure", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.recovery).toBeUndefined();
    expect(record?.meta.turns).toBe(2);
  });

  it("does not treat non-model internal exceptions as recoverable model failures", async () => {
    const systemEvents: string[] = [];
    let callCount = 0;
    const model: ModelAdapter = {
      id: "internal-exception-model",
      async *stream(): AsyncGenerator<StreamEvent> {
        callCount++;
        yield* [] as StreamEvent[];
        throw new Error("internal invariant failed");
      },
    };
    const bindings = createMemoryBindings(["Trigger internal failure", "/continue", "/exit"]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
    });
    expect(callCount).toBe(1);
    expect(
      systemEvents.some(
        (message) =>
          message.includes("Run failed:") && message.includes("internal invariant failed"),
      ),
    ).toBe(true);
    expect(systemEvents.some((message) => message.includes("Use /continue"))).toBe(false);
  });

  it.each([
    true,
    false,
  ])("transparently retries after a completed tool, including repeated failures (persistence=%s)", async (persistence) => {
    const systemEvents: string[] = [];
    const userMessages: string[] = [];
    const modelCalls: Message[][] = [];
    const bindings = createMemoryBindings([
      "Inspect before failure",
      "/continue",
      "/continue",
      "Follow up",
      "/exit",
    ]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    bindings.logUserMessage = (message) => userMessages.push(message);
    let callIndex = 0;
    const adapter: ModelAdapter = {
      id: "post-tool-failure-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        modelCalls.push(messages.map((message) => ({ ...message })));
        const currentCall = callIndex++;
        if (currentCall === 0) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "completed-before-failure",
              name: "list_directory",
              arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
            },
          };
          return;
        }
        if (currentCall === 1 || currentCall === 2) {
          throw new ModelCallError("provider unavailable after tool", {
            modelId: "post-tool-failure-model",
            code: "server_error",
          });
        }
        yield { type: "text", content: "Continued from the recorded tool result." };
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);

    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      ...(persistence
        ? {
            sessionId: "post-tool-failure",
            sessionStartMode: "new" as const,
            session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
          }
        : {}),
    });

    expect(callIndex).toBe(5);
    expect(systemEvents).toContain("Retrying the previous model request…\n");
    expect(userMessages).toEqual(["Inspect before failure", "Follow up"]);
    // Retry the failed dispatch, not the entire tool loop or a synthetic user turn.
    expect(modelCalls[2]).toEqual(modelCalls[1]);
    expect(modelCalls[3]).toEqual(modelCalls[1]);
    for (const call of modelCalls.slice(1)) {
      expect(
        call.filter(
          (message) =>
            message.role === "tool" && message.tool_call_id === "completed-before-failure",
        ),
      ).toHaveLength(1);
      expect(
        call.some((message) =>
          messageContentToText(message.content).includes("Continue the previous task"),
        ),
      ).toBe(false);
    }
    expect(
      modelCalls[4]
        ?.filter((message) => message.role === "user" && !isInstructionMessage(message))
        .map((message) => messageContentToText(message.content)),
    ).toEqual(["Inspect before failure", "Follow up"]);

    if (!persistence) return;
    const stored = await readSessionEvents(workspaceRoot, "post-tool-failure", { sessionsRoot });
    expect(
      stored.events.filter(
        (event) => isKnownSessionEvent(event) && event.type === "user_input_recorded",
      ),
    ).toHaveLength(2);
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(["completed", "completed"]);
    const record = await resumeSession(workspaceRoot, "post-tool-failure", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.recovery).toBeUndefined();
    expect(record?.messages.filter((message) => message.role === "tool")).toHaveLength(1);
  });

  it("keeps completed tool history when the user submits a new task instead of retrying", async () => {
    const calls: Message[][] = [];
    const adapter: ModelAdapter = {
      id: "abandoned-post-tool-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        if (calls.length === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "abandoned-tool",
              name: "list_directory",
              arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
            },
          };
          return;
        }
        if (calls.length === 2) {
          throw new ModelCallError("gateway unavailable", {
            modelId: "abandoned-post-tool-model",
            code: "connection_error",
          });
        }
        yield { type: "text", content: "New task completed." };
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);
    await runEvilJellyHost(createMemoryBindings(["Inspect once", "New task", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "abandoned-post-tool",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });
    expect(calls).toHaveLength(3);
    expect(
      calls[2]
        ?.filter((message) => message.role === "user" && !isInstructionMessage(message))
        .map((message) => messageContentToText(message.content)),
    ).toEqual(["Inspect once", "New task"]);
    expect(calls[2]?.filter((message) => message.tool_call_id === "abandoned-tool")).toHaveLength(
      1,
    );
    const stored = await readSessionEvents(workspaceRoot, "abandoned-post-tool", { sessionsRoot });
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(["error", "completed"]);
  });

  it.each([
    { nextInput: "New task", priorTurn: true },
    { nextInput: "/continue", priorTurn: true },
    { nextInput: "/continue", priorTurn: false },
  ])("keeps manual compaction after a pending retry (next=$nextInput, priorTurn=$priorTurn)", async ({
    nextInput,
    priorTurn,
  }) => {
    const calls: Message[][] = [];
    const summary = "The workspace inspection found README.md; continue from that result.";
    const oldAnswer = "Verbose pre-compaction assistant history.";
    const adapter: ModelAdapter = {
      id: "compact-pending-retry-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        if (priorTurn && calls.length === 1) {
          yield { type: "text", content: oldAnswer };
          return;
        }
        switch (calls.length - (priorTurn ? 1 : 0)) {
          case 1:
            yield {
              type: "tool_call",
              toolCall: {
                index: 0,
                id: "tool-before-compression",
                name: "list_directory",
                arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
              },
            };
            return;
          case 2:
            throw new ModelCallError("provider unavailable after tool", {
              modelId: "compact-pending-retry-model",
              code: "timeout",
            });
          case 3:
            yield { type: "text", content: summary };
            return;
          default:
            yield { type: "text", content: "Finished using the compacted context." };
        }
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);
    await runEvilJellyHost(
      createMemoryBindings([
        ...(priorTurn ? ["Earlier task"] : []),
        "Inspect before failure",
        "/compress",
        nextInput,
        "/exit",
      ]),
      {
        runControl: createInteractiveRunControl(),
        model,
        sessionId: "compact-pending-retry",
        sessionStartMode: "new",
        session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
      },
    );

    expect(calls).toHaveLength(priorTurn ? 5 : 4);
    const summaryInput = calls.at(-2) ?? [];
    expect(
      summaryInput.some(
        (message) => messageContentToText(message.content) === "Inspect before failure",
      ),
    ).toBe(true);
    expect(summaryInput).toContainEqual(
      expect.objectContaining({
        role: "tool",
        tool_call_id: "tool-before-compression",
        content: expect.stringContaining("README.md"),
      }),
    );
    const nextRequest = calls.at(-1) ?? [];
    expect(nextRequest.some(isCompactionBridgeMessage)).toBe(true);
    expect(nextRequest.some((message) => message.role === "tool")).toBe(false);
    expect(nextRequest.some((message) => messageContentToText(message.content) === oldAnswer)).toBe(
      false,
    );
    expect(
      nextRequest.some((message) => messageContentToText(message.content).includes(summary)),
    ).toBe(true);

    const stored = await readSessionEvents(workspaceRoot, "compact-pending-retry", {
      sessionsRoot,
    });
    expect(stored.events.filter((event) => event.type === "context_compacted")).toMatchObject([
      { trigger: "manual", beforeMessageCount: priorTurn ? 5 : 3 },
    ]);
    const record = await resumeSession(workspaceRoot, "compact-pending-retry", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.recovery).toBeUndefined();
    expect(record?.messages.some(isCompactionBridgeMessage)).toBe(true);
    expect(record?.messages.some((message) => message.role === "tool")).toBe(false);
    // Compaction changes model context, not the original user/tool transcript or Turn identity.
    expect(record?.transcript?.filter((item) => item.type === "tool")).toHaveLength(1);
    expect(
      record?.transcript?.flatMap((item) => (item.type === "user" ? [item.content] : [])),
    ).toEqual([
      ...(priorTurn ? ["Earlier task"] : []),
      "Inspect before failure",
      ...(nextInput === "/continue" ? [] : [nextInput]),
    ]);
  });

  it.each([
    "empty",
    "interrupted",
  ])("preserves the original pending retry when manual compaction is %s", async (outcome) => {
    const calls: Message[][] = [];
    const systemEvents: string[] = [];
    const bindings = createMemoryBindings([
      "Inspect before failure",
      "/compress",
      "/continue",
      "/exit",
    ]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    const adapter: ModelAdapter = {
      id: "unsuccessful-compaction-model",
      async *stream(messages, options): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        switch (calls.length) {
          case 1:
            yield {
              type: "tool_call",
              toolCall: {
                index: 0,
                id: "tool-before-failed-compression",
                name: "list_directory",
                arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
              },
            };
            return;
          case 2:
            throw new ModelCallError("provider unavailable after tool", {
              modelId: "unsuccessful-compaction-model",
              code: "timeout",
            });
          case 3:
            if (outcome === "interrupted") {
              expect(interruptActiveTask("Cancel manual compaction")).toMatchObject({
                status: "interrupted",
                task: { name: "session_compression" },
              });
              if (!options?.signal) throw new Error("expected compaction operation signal");
              throw AbortError.fromSignal(options.signal);
            }
            yield { type: "text", content: " \n" };
            return;
          default:
            yield { type: "text", content: "Continued from the original tool result." };
        }
      },
    };
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model: augmentModel(adapter, [withRetry({ maxAttempts: 1, connectionRetry: "bounded" })]),
      sessionId: "unsuccessful-compaction",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(calls).toHaveLength(4);
    expect(calls[3]).toEqual(calls[1]);
    expect(systemEvents).toContain(
      outcome === "interrupted"
        ? "Compression interrupted by user.\n"
        : "Compression failed: summarization produced no usable summary.\n",
    );
    const stored = await readSessionEvents(workspaceRoot, "unsuccessful-compaction", {
      sessionsRoot,
    });
    expect(stored.events.some((event) => event.type === "context_compacted")).toBe(false);
  });

  it("closes a pending transparent retry when the user exits", async () => {
    const adapter: ModelAdapter = {
      id: "abandoned-retry-model",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield* [] as StreamEvent[];
        throw new ModelCallError("gateway unavailable", {
          modelId: "abandoned-retry-model",
          code: "server_error",
        });
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);

    await runEvilJellyHost(createMemoryBindings(["Try once", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "abandoned-retry",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    const stored = await readSessionEvents(workspaceRoot, "abandoned-retry", { sessionsRoot });
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(["error"]);
  });

  it("keeps blocked model configuration failures in the router without offering recovery", async () => {
    const systemEvents: string[] = [];
    const bindings = createMemoryBindings(["Use the model", "/continue", "/exit"]);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    let callCount = 0;
    const model: ModelAdapter = {
      id: "blocked-auth-model",
      async *stream(): AsyncGenerator<StreamEvent> {
        yield* [] as StreamEvent[];
        callCount += 1;
        throw new ModelCallError("invalid API key", {
          modelId: "blocked-auth-model",
          code: "auth_error",
        });
      },
    };

    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "blocked-auth",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(callCount).toBe(1);
    expect(systemEvents).toContain(
      "\n[System] Current task cannot continue: invalid API key. Fix the model credentials or endpoint configuration, then restart Evil.\n",
    );
    expect(systemEvents).toContain("No failed or interrupted task is available to continue.\n");
  });

  it.each([
    "retry",
    "post-tool",
    "interrupted",
    "resumed",
  ] as const)("preserves image metadata through /continue (%s) and subsequent turns", async (mode) => {
    const imagePath = path.join(workspaceRoot, "recovery.png");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
      "base64",
    );
    await fs.writeFile(imagePath, bytes);
    const imageInput: MemoryInput = {
      document: [
        { type: "text", text: "Inspect the recovery image " },
        { type: "token", kind: "image", attachmentId: "recovery-image" },
      ],
      attachments: [
        {
          id: "recovery-image",
          kind: "image",
          path: imagePath,
          mimeType: "image/png",
          detail: "high",
          ownership: "borrowed",
        },
      ],
    };
    const calls: Message[][] = [];
    const systemEvents: string[] = [];
    let callIndex = 0;
    const adapter: ModelAdapter = {
      id: "image-recovery-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        const currentCall = callIndex++;
        if (mode !== "retry" && currentCall === 0) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "image-inspection",
              name: "list_directory",
              arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
            },
          };
          return;
        }
        if (currentCall === (mode !== "retry" ? 1 : 0)) {
          if (mode === "retry" || mode === "post-tool") {
            throw new ModelCallError("provider unavailable", {
              modelId: "image-recovery-model",
              code: "timeout",
            });
          }
          throw new AbortError("user interrupted");
        }
        yield { type: "text", content: "Image recovered." };
      },
    };
    const model = augmentModel(adapter, [
      withRetry({ maxAttempts: 1, connectionRetry: "bounded" }),
    ]);
    const session = { enabled: true as const, appVersion: "1.0.0", sessionsRoot, blobRoot };
    const bindings = createMemoryBindings(
      mode === "resumed"
        ? [imageInput, "/exit"]
        : [imageInput, "/continue", "Inspect it again", "/exit"],
    );
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "image-recovery",
      sessionStartMode: "new",
      session,
    });
    if (mode === "resumed") {
      const record = await resumeSession(workspaceRoot, "image-recovery", {
        originator: "evil-jelly-cli",
        appVersion: "1.0.0",
        sessionsRoot,
        blobRoot,
      });
      const seed = buildSessionResumeSeed(record!);
      const resumedBindings = createMemoryBindings(["/continue", "Inspect it again", "/exit"]);
      resumedBindings.logSystemEvent = (message) => systemEvents.push(message);
      await runEvilJellyHost(resumedBindings, {
        runControl: createInteractiveRunControl(),
        model,
        sessionId: "image-recovery",
        sessionStartMode: "resumed",
        seedContext: seed.activeContext,
        seedRecovery: seed.recovery,
        session,
      });
    }
    expect(calls).toHaveLength(mode !== "retry" ? 4 : 3);
    if (mode === "post-tool") {
      expect(calls[2]).toEqual(calls[1]);
    }
    for (const call of calls) {
      const images = call.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.filter((part) => part.type === "image")
          : [],
      );
      expect(images).toEqual([
        {
          type: "image",
          image: { url: `data:image/png;base64,${bytes.toString("base64")}`, detail: "high" },
        },
      ]);
      for (const message of call) {
        if (
          Array.isArray(message.content) &&
          message.content.some((part) => part.type === "image")
        ) {
          expect(message.extra).toBeUndefined();
        }
      }
    }
    expect(systemEvents.join("\n")).not.toContain("Missing image media type");
    const record = await resumeSession(workspaceRoot, "image-recovery", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
      blobRoot,
    });
    expect(record?.recovery).toBeUndefined();
  });

  it.each([
    true,
    false,
  ])("withdraws fresh inputs cancelled without progress (persistence=%s)", async (persistence) => {
    const calls: Message[][] = [];
    const updates: TranscriptTurnUpdate[] = [];
    const systemEvents: string[] = [];
    const model: ModelAdapter = {
      id: "withdraw-input-model",
      async *stream(messages, options): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        if (calls.length === 1 || calls.length === 3 || calls.length === 5) {
          const signal = options?.signal;
          if (!signal) throw new Error("expected operation signal");
          queueMicrotask(() => interruptActiveTask("withdraw fresh input"));
          await new Promise<void>((_resolve, reject) => {
            const abort = () => reject(AbortError.fromSignal(signal));
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
          return;
        }
        yield { type: "text", content: "Kept answer." };
      },
    };
    const bindings = createMemoryBindings([
      "First cancelled",
      "/continue",
      "Keep this",
      "Keep this",
      "/continue",
      "New question",
      "Final cancelled",
      "/continue",
      "/exit",
    ]);
    const restoredInputs: MemoryInput[] = [];
    bindings.restoreWithdrawnInput = (input) => restoredInputs.push(input);
    bindings.onTranscriptTurn = (update) => updates.push(update);
    bindings.logSystemEvent = (message) => systemEvents.push(message);
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      ...(persistence
        ? {
            sessionId: "withdraw-input",
            sessionStartMode: "new" as const,
            session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
          }
        : {}),
    });
    expect(calls).toHaveLength(5);
    expect(
      systemEvents.filter(
        (message) => message === "No failed or interrupted task is available to continue.\n",
      ),
    ).toHaveLength(3);
    const withdrawnIds = updates
      .filter((update) => update.withdrawn)
      .map((update) => update.turnId);
    expect(withdrawnIds).toHaveLength(3);
    const progressedIds = updates
      .filter((update) => update.hasProgress)
      .map((update) => update.turnId);
    expect(progressedIds).toHaveLength(2);
    expect(progressedIds.some((id) => withdrawnIds.includes(id))).toBe(false);
    expect(restoredInputs).toEqual([
      textPromptInput("First cancelled"),
      textPromptInput("Keep this"),
      textPromptInput("Final cancelled"),
    ]);
    const lastCall = calls[3] ?? [];
    const userTexts = lastCall
      .filter((message) => message.role === "user")
      .map((message) => messageContentToText(message.content));
    expect(userTexts).not.toContain("First cancelled");
    expect(userTexts.filter((text) => text === "Keep this")).toHaveLength(1);
    expect(userTexts).toContain("New question");
    expect(userTexts.some((text) => text.includes("Continue the previous task"))).toBe(false);
    expect(
      lastCall.some(
        (message) =>
          message.role === "assistant" && messageContentToText(message.content) === "Kept answer.",
      ),
    ).toBe(true);
    if (!persistence) return;
    const record = await resumeSession(workspaceRoot, "withdraw-input", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.meta).toMatchObject({ turns: 2, title: "Keep this" });
    expect(record?.recovery).toBeUndefined();
    expect(
      record?.transcript?.flatMap((item) => (item.type === "user" ? [item.content] : [])),
    ).toEqual(["Keep this", "New question"]);
    expect(
      record?.messages.some(
        (message) => messageContentToText(message.content) === "First cancelled",
      ),
    ).toBe(false);
    const stored = await readSessionEvents(workspaceRoot, "withdraw-input", { sessionsRoot });
    expect(
      stored.events.filter((event) => event.type === "turn_completed" && event.inputWithdrawn),
    ).toHaveLength(3);
    const seed = buildSessionResumeSeed(record!);
    await runEvilJellyHost(createMemoryBindings(["/continue", "After restart", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "withdraw-input",
      sessionStartMode: "resumed",
      seedContext: seed.activeContext,
      seedRecovery: seed.recovery,
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });
    expect(calls).toHaveLength(6);
    expect(
      calls.at(-1)?.some((message) => messageContentToText(message.content) === "First cancelled"),
    ).toBe(false);
  });

  it("keeps a directly streaming input on Esc and continues it instead of withdrawing it", async () => {
    const updates: TranscriptTurnUpdate[] = [];
    const restored: MemoryInput[] = [];
    const calls: Message[][] = [];
    const bindings = createMemoryBindings(["Answer directly", "/continue", "/exit"]);
    bindings.onTranscriptTurn = (update) => updates.push(update);
    bindings.restoreWithdrawnInput = (input) => restored.push(input);
    bindings.printOut = (text) => {
      if (calls.length !== 1 || !text) return;
      // The progress update must precede printing, while the provider has not completed a round.
      expect(updates.at(-1)).toMatchObject({ status: "running", hasProgress: true });
      interruptActiveTask("Esc after visible answer started");
    };
    const model: ModelAdapter = {
      id: "interrupt-direct-reply-model",
      async *stream(messages, options): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        if (calls.length === 1) {
          yield { type: "text", content: "Visible partial answer" };
          const signal = options?.signal;
          if (!signal) throw new Error("expected operation signal");
          await new Promise<void>((_resolve, reject) => {
            const abort = () => reject(AbortError.fromSignal(signal));
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
          return;
        }
        yield { type: "text", content: "Completed answer." };
      },
    };
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "direct-reply-interruption",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });
    expect(calls).toHaveLength(2);
    expect(restored).toEqual([]);
    expect(updates.some((update) => update.withdrawn)).toBe(false);
    expect(
      calls[1]
        ?.filter((message) => message.role === "user" && !isInstructionMessage(message))
        .map((message) => messageContentToText(message.content)),
    ).toEqual(["Answer directly"]);
    const record = await resumeSession(workspaceRoot, "direct-reply-interruption", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.meta).toMatchObject({ turns: 1, title: "Answer directly" });
    expect(record?.recovery).toBeUndefined();
    const events = await readSessionEvents(workspaceRoot, "direct-reply-interruption", {
      sessionsRoot,
    });
    expect(
      events.events.some((event) => event.type === "turn_completed" && event.inputWithdrawn),
    ).toBe(false);
  });

  it.each([
    true,
    false,
  ])("returns owned rich input on withdrawal without losing its image (restore=%s)", async (restore) => {
    const imagePath = path.join(tmpDir, "withdrawn-clipboard.png");
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
      "base64",
    );
    await fs.writeFile(imagePath, bytes);
    const input: MemoryInput = {
      document: [
        { type: "text", text: "Inspect " },
        { type: "token", kind: "paste", text: "original\npaste" },
        { type: "token", kind: "file", attachmentId: "file" },
        { type: "token", kind: "image", attachmentId: "image" },
      ],
      attachments: [
        { id: "file", kind: "file", path: "README.md" },
        {
          id: "image",
          kind: "image",
          path: imagePath,
          mimeType: "image/png",
          ownership: "composer_temp",
        },
      ],
    };
    const restored: MemoryInput[] = [];
    const bindings = createMemoryBindings([input, ...(restore ? [input] : []), "/exit"]);
    if (restore) bindings.restoreWithdrawnInput = (value) => restored.push(value);
    let calls = 0;
    const model: ModelAdapter = {
      id: "withdraw-and-restore-model",
      async *stream(): AsyncGenerator<StreamEvent> {
        calls += 1;
        if (calls === 1) throw new AbortError("Stopped by user (/stop or Esc)");
        yield { type: "text", content: "Restored image received." };
      },
    };
    await runEvilJellyHost(bindings, {
      runControl: createInteractiveRunControl(),
      model,
      sessionId: "withdraw-and-restore",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot, blobRoot },
    });
    expect(restored).toEqual(restore ? [input] : []);
    expect(calls).toBe(restore ? 2 : 1);
    await expect(fs.access(imagePath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { mode: "live without persistence", persistence: false, restart: false, outcome: "aborted" },
    { mode: "live without persistence", persistence: false, restart: false, outcome: "succeeded" },
    { mode: "live with persistence", persistence: true, restart: false, outcome: "aborted" },
    { mode: "live with persistence", persistence: true, restart: false, outcome: "succeeded" },
    { mode: "resumed", persistence: true, restart: true, outcome: "aborted" },
    { mode: "resumed", persistence: true, restart: true, outcome: "succeeded" },
  ] as const)("continues from structured $outcome facts ($mode), not command formatting", async ({
    persistence,
    restart,
    outcome,
  }) => {
    const aborted = outcome === "aborted";
    const execute = vi.spyOn(commandExecution, "executeShellCommand").mockResolvedValue({
      exitCode: aborted ? null : 0,
      output: "opaque output",
      capture: { totalBytes: 13, retainedBytes: 13, omittedBytes: 0 },
      ...(aborted ? { error: { code: "EABORTED" } } : {}),
    });
    // The abort body contains no hint; the successful body deliberately looks interrupted.
    vi.spyOn(commandOutput, "renderCommandOutput").mockResolvedValue(
      aborted ? "opaque result" : 'Tool "run_command" execution failed: AbortError: printed text',
    );
    const calls: Message[][] = [];
    const model: ModelAdapter = {
      id: "structured-outcome-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages);
        if (calls.length === 1) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "structured-command",
              name: "run_command",
              arguments: JSON.stringify({
                command: "example",
                declaredSafety: "read_only",
                reason: "test",
              }),
            },
          };
          return;
        }
        if (calls.length === 2) throw new AbortError("interrupted model round after tool result");
        yield { type: "text", content: "Continued from recorded facts." };
      },
    };
    const sessionId = "structured-outcome";
    const sessionOptions = persistence
      ? {
          sessionId,
          session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
        }
      : {};
    await runEvilJellyHost(
      createMemoryBindings(["Inspect command", ...(restart ? [] : ["/continue"]), "/exit"]),
      {
        runControl: createInteractiveRunControl(),
        model,
        ...sessionOptions,
        ...(persistence ? { sessionStartMode: "new" as const } : {}),
      },
    );
    if (restart) {
      const record = await resumeSession(workspaceRoot, sessionId, {
        originator: "evil-jelly-cli",
        appVersion: "1.0.0",
        sessionsRoot,
      });
      const seed = buildSessionResumeSeed(record!);
      await runEvilJellyHost(createMemoryBindings(["/continue", "/exit"]), {
        runControl: createInteractiveRunControl(),
        model,
        ...sessionOptions,
        sessionStartMode: "resumed",
        seedContext: seed.activeContext,
        seedRecovery: seed.recovery,
      });
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(3);
    const continued = calls[2]!;
    expect(
      continued.some(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("partial side effects"),
      ),
    ).toBe(aborted);
    const toolMessage = continued.find((message) => message.role === "tool");
    expect(toolMessage).toBeDefined();
    expect(toolMessage).not.toHaveProperty("extra");
    expect(toolMessage).not.toHaveProperty("outcome");
  });

  it("restores /continue recovery after exiting and resuming an interrupted session", async () => {
    let firstCall = true;
    const interruptedModel: ModelAdapter = {
      id: "durable-recovery-model",
      async *stream(): AsyncGenerator<StreamEvent> {
        if (firstCall) {
          firstCall = false;
          yield {
            type: "tool_call",
            toolCall: { index: 0, id: "durable-list", name: "list_directory", arguments: "{}" },
          };
          return;
        }
        throw new AbortError("user interrupted");
      },
    };
    await runEvilJellyHost(createMemoryBindings(["Recover after restart", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model: interruptedModel,
      sessionId: "durable-recovery",
      sessionStartMode: "new",
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    const record = await resumeSession(workspaceRoot, "durable-recovery", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(record?.recovery).toMatchObject({
      status: "interrupted",
      reason: "user_abort",
      hasUnknownToolOutcome: false,
    });
    const seed = buildSessionResumeSeed(record!);
    expect(seed.recovery).toMatchObject({
      status: "interrupted",
      strategy: "resume_with_context",
    });

    const resumedCalls: Message[][] = [];
    const resumedModel: ModelAdapter = {
      id: "durable-recovery-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        resumedCalls.push(messages.map((message) => ({ ...message })));
        yield { type: "text", content: "Recovered after restart." };
      },
    };
    await runEvilJellyHost(createMemoryBindings(["/continue", "/exit"]), {
      runControl: createInteractiveRunControl(),
      model: resumedModel,
      sessionId: "durable-recovery",
      sessionStartMode: "resumed",
      seedContext: seed.activeContext,
      seedBudget: seed.budget,
      seedMcpState: seed.mcp,
      seedRecovery: seed.recovery,
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    const resumedCall = resumedCalls[0] ?? [];
    expect(
      resumedCall.filter(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("Recover after restart"),
      ),
    ).toHaveLength(1);
    expect(
      resumedCall.some(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("Continue the previous task"),
      ),
    ).toBe(false);
    const recovered = await resumeSession(workspaceRoot, "durable-recovery", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(recovered?.recovery).toBeUndefined();
    expect(recovered?.meta.turns).toBe(1);
    expect(recovered?.transcript?.filter((item) => item.type === "user")).toHaveLength(1);
    expect(
      resumedCall.some(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("Recover after restart"),
      ),
    ).toBe(true);
    expect(
      resumedCall.some(
        (message) =>
          message.role === "system" &&
          messageContentToText(message.content).includes(
            "The previous task was interrupted by the user.",
          ),
      ),
    ).toBe(false);
  });

  it("keeps an interrupted multi-round turn in live and resumed context", async () => {
    const modelCalls: Message[][] = [];
    let callIndex = 0;
    const model: ModelAdapter = {
      id: "interruptible-conversation-model",
      async *stream(messages, options): AsyncGenerator<StreamEvent> {
        modelCalls.push(messages.map((message) => ({ ...message })));
        const currentCall = callIndex++;
        if (currentCall === 0) {
          yield {
            type: "tool_call",
            toolCall: {
              index: 0,
              id: "interrupted-list-call",
              name: "list_directory",
              arguments: JSON.stringify({ dirPath: ".", depth: 1 }),
            },
          };
          return;
        }
        if (currentCall === 1 || currentCall === 2) {
          const signal = options?.signal;
          if (!signal) throw new Error("expected operation-aware model signal");
          queueMicrotask(() => interruptActiveTask("interrupt test model turn"));
          await new Promise<void>((_resolve, reject) => {
            const rejectAbort = () => reject(AbortError.fromSignal(signal));
            if (signal.aborted) {
              rejectAbort();
              return;
            }
            signal.addEventListener("abort", rejectAbort, { once: true });
          });
          return;
        }
        yield { type: "text", content: "Continued with the interrupted work in context." };
      },
    };

    await runEvilJellyHost(
      createMemoryBindings(["Inspect before interruption", "/continue", "/continue", "/exit"]),
      {
        runControl: createInteractiveRunControl(),
        model,
        sessionId: "interrupted-context",
        sessionStartMode: "new",
        seedContext: [
          { role: "user", content: "Earlier compacted request" },
          { role: "assistant", content: "Earlier compacted checkpoint" },
        ],
        session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
      },
    );

    const hasText = (messages: readonly Message[], role: Message["role"], text: string) =>
      messages.some(
        (message) =>
          message.role === role &&
          message.content !== null &&
          messageContentToText(message.content).includes(text),
      );

    expect(modelCalls).toHaveLength(4);
    expect(modelCalls[3]).toEqual(modelCalls[2]);
    const continuedCall = modelCalls[3] ?? [];
    expect(hasText(continuedCall, "user", "Inspect before interruption")).toBe(true);
    expect(hasText(continuedCall, "user", "Continue the previous task")).toBe(false);
    expect(continuedCall.filter((message) => message.role === "system")).toEqual(
      modelCalls[0]?.filter((message) => message.role === "system"),
    );
    expect(
      continuedCall.some((message) =>
        message.tool_calls?.some((call) => call.id === "interrupted-list-call"),
      ),
    ).toBe(true);
    expect(
      continuedCall.some(
        (message) => message.role === "tool" && message.tool_call_id === "interrupted-list-call",
      ),
    ).toBe(true);

    const resumed = await resumeSession(workspaceRoot, "interrupted-context", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    const resumedMessages = resumed?.messages ?? [];
    expect(hasText(resumedMessages, "user", "Inspect before interruption")).toBe(true);
    expect(hasText(resumedMessages, "user", "Continue the previous task")).toBe(false);
    expect(hasText(resumedMessages, "assistant", "Continued with the interrupted work")).toBe(true);
    expect(
      resumedMessages.some((message) =>
        message.tool_calls?.some((call) => call.id === "interrupted-list-call"),
      ),
    ).toBe(true);
    expect(
      resumedMessages.some(
        (message) => message.role === "tool" && message.tool_call_id === "interrupted-list-call",
      ),
    ).toBe(true);

    const stored = await readSessionEvents(workspaceRoot, "interrupted-context", { sessionsRoot });
    expect(
      stored.events
        .filter((event) => isKnownSessionEvent(event) && event.type === "turn_completed")
        .map((event) => (event.type === "turn_completed" ? event.status : undefined)),
    ).toEqual(["interrupted", "interrupted", "completed"]);
  });

  it.each([
    true,
    false,
  ])("adds one tool-recovery prompt across interrupted continuations and failed retries (persistence=%s)", async (persistence) => {
    const sessionId = "tool-recovery-prompt";
    const recorder = await openSessionRecorder({
      workspaceRoot,
      sessionId,
      traceId: "crashed-tool-trace",
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      modelId: "tool-recovery-model",
      cwd: workspaceRoot,
      sessionsRoot,
    });
    await recordInitialTextInput(recorder, "tool-recovery-turn", "Inspect interrupted work");
    await recorder.recordMessage(
      "tool-recovery-turn",
      { kind: "model" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "unknown-tool-call", name: "list_directory", arguments: "{}" }],
      },
    );
    await recorder.close();
    const loadSeed = async () => {
      const record = await resumeSession(workspaceRoot, sessionId, {
        originator: "evil-jelly-cli",
        appVersion: "1.0.0",
        sessionsRoot,
      });
      return buildSessionResumeSeed(record!);
    };
    const calls: Message[][] = [];
    const model: ModelAdapter = {
      id: "tool-recovery-model",
      async *stream(messages): AsyncGenerator<StreamEvent> {
        calls.push(messages.map((message) => ({ ...message })));
        if (calls.length === 1) throw new AbortError("continue interrupted without progress");
        if (calls.length === 2) {
          throw new ModelCallError("retry failed before output", {
            modelId: "tool-recovery-model",
            code: "unknown",
          });
        }
        yield { type: "text", content: "Recovered without replaying tools." };
      },
    };
    const run = async (inputs: string[]) => {
      const seed = await loadSeed();
      await runEvilJellyHost(createMemoryBindings(inputs), {
        runControl: createInteractiveRunControl(),
        model,
        seedContext: seed.activeContext,
        seedRecovery: seed.recovery,
        ...(persistence
          ? {
              sessionId,
              sessionStartMode: "resumed" as const,
              session: { enabled: true as const, appVersion: "1.0.0", sessionsRoot },
            }
          : {}),
      });
    };
    if (persistence) {
      await run(["/continue", "/exit"]);
      await run(["/continue", "/continue", "/exit"]);
    } else {
      await run(["/continue", "/continue", "/continue", "/exit"]);
    }

    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[2]).toEqual(calls[0]);
    const firstCall = calls[0] ?? [];
    expect(firstCall.at(-1)?.role).toBe("user");
    expect(messageContentToText(firstCall.at(-1)?.content ?? null)).toContain(
      "partial side effects may have occurred",
    );
    expect(firstCall.filter((message) => message.role === "tool")).toHaveLength(1);
    expect(
      firstCall.filter(
        (message) =>
          message.role === "user" &&
          messageContentToText(message.content).includes("Continue the previous task"),
      ),
    ).toHaveLength(1);
    if (!persistence) return;
    const stored = await readSessionEvents(workspaceRoot, sessionId, { sessionsRoot });
    expect(
      stored.events.filter(
        (event) =>
          isKnownSessionEvent(event) &&
          event.type === "message_recorded" &&
          event.source.kind === "recovery" &&
          event.message.role === "user",
      ),
    ).toHaveLength(1);
    const recovered = await resumeSession(workspaceRoot, sessionId, {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(recovered?.meta.turns).toBe(1);
    expect(recovered?.transcript?.filter((item) => item.type === "user")).toHaveLength(1);
    expect(recovered?.recovery).toBeUndefined();
  });

  it("does not automatically rerun a user-only turn recovered from a crashed segment", async () => {
    const crashed = await openSessionRecorder({
      workspaceRoot,
      sessionId: "user-only-crash",
      traceId: "crashed-trace",
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      modelId: "test-model",
      cwd: workspaceRoot,
      sessionsRoot,
    });
    await recordInitialTextInput(crashed, "incomplete-turn", "do not replay this automatically");
    await crashed.close();

    const seed = await resumeSession(workspaceRoot, "user-only-crash", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
    });
    expect(seed?.messages).toEqual([
      expect.objectContaining({ role: "user", content: "do not replay this automatically" }),
    ]);

    const model = createMockModel();
    await runEvilJellyHost(createMemoryBindings(["/exit"]), {
      runControl: createInteractiveRunControl(),
      model: model.adapter,
      sessionId: "user-only-crash",
      sessionStartMode: "resumed",
      seedContext: seed?.messages,
      seedBudget: seed?.meta.budget,
      session: { enabled: true, appVersion: "1.0.0", sessionsRoot },
    });

    expect(model.calls.count()).toBe(0);
    const stored = await readSessionEvents(workspaceRoot, "user-only-crash", { sessionsRoot });
    const starts = stored.events.filter(
      (event) => isKnownSessionEvent(event) && event.type === "run_segment_started",
    );
    const recoveredTurn = stored.events.find(
      (event) =>
        isKnownSessionEvent(event) &&
        event.type === "turn_completed" &&
        event.turnId === "incomplete-turn",
    );
    const ended = stored.events.filter(
      (event) => isKnownSessionEvent(event) && event.type === "run_segment_ended",
    );
    expect(starts).toHaveLength(2);
    expect(recoveredTurn).toMatchObject({ status: "interrupted" });
    expect(recoveredTurn?.seq).toBeGreaterThan(starts[1]?.seq ?? Number.POSITIVE_INFINITY);
    expect(ended).toHaveLength(1);
    expect(ended[0]?.seq).toBeGreaterThan(recoveredTurn?.seq ?? Number.POSITIVE_INFINITY);
  });

  it("resumes copied image blobs after source deletion and preserves them through compaction", async () => {
    process.env.OPENAI_CONTEXT_WINDOW = "50000";
    const imageBytes = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(imageBytes);
    imageBytes.write("IHDR", 12, "ascii");
    imageBytes.writeUInt32BE(4096, 16);
    imageBytes.writeUInt32BE(4096, 20);
    const sourcePaths = await Promise.all(
      Array.from({ length: 5 }, async (_, index) => {
        const sourcePath = path.join(tmpDir, `clipboard-${index}.png`);
        await fs.writeFile(sourcePath, imageBytes);
        return sourcePath;
      }),
    );

    const firstModel = createMockModel();
    firstModel.sequence([
      {
        type: "text",
        content: "I inspected the attached images.",
        usage: { promptTokens: 20, completionTokens: 4, totalTokens: 24 },
      },
    ]);
    await runEvilJellyHost(
      createMemoryBindings([
        {
          document: [
            { type: "text" as const, text: "Compare these screenshots " },
            ...sourcePaths.flatMap((_, index) => [
              ...(index > 0 ? [{ type: "text" as const, text: " " }] : []),
              {
                type: "token" as const,
                kind: "image" as const,
                attachmentId: `image-${index + 1}`,
              },
            ]),
          ],
          attachments: sourcePaths.map((sourcePath, index) => ({
            id: `image-${index + 1}`,
            kind: "image" as const,
            path: sourcePath,
            mimeType: "image/png" as const,
            detail: "auto" as const,
            ownership: "borrowed" as const,
          })),
        },
        "/exit",
      ]),
      {
        runControl: createInteractiveRunControl(),
        model: firstModel.adapter,
        sessionId: "image-lifecycle",
        sessionStartMode: "new",
        session: {
          enabled: true,
          appVersion: "1.0.0",
          sessionsRoot,
          blobRoot,
        },
      },
    );
    await Promise.all(sourcePaths.map((sourcePath) => fs.unlink(sourcePath)));

    const beforeResume = await readSessionEvents(workspaceRoot, "image-lifecycle", {
      sessionsRoot,
    });
    const storedInitialInput = beforeResume.events.find(
      (event) => isKnownSessionEvent(event) && event.type === "user_input_recorded",
    );
    expect(
      storedInitialInput &&
        isKnownSessionEvent(storedInitialInput) &&
        storedInitialInput.type === "user_input_recorded"
        ? imageUrls([projectFrozenUserInputMessage(storedInitialInput.input)])
        : [],
    ).toHaveLength(5);

    const firstResume = await resumeSession(workspaceRoot, "image-lifecycle", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
      blobRoot,
    });
    expect(firstResume).toBeDefined();
    expect(imageUrls(firstResume?.messages ?? [])).toHaveLength(5);
    expect(
      imageUrls(firstResume?.messages ?? []).every((url) => url.startsWith("rejelly-blob://")),
    ).toBe(true);
    const firstTranscriptUser = firstResume?.transcript?.find(
      (item) => item.type === "user" && item.inputKind === "initial",
    );
    expect(firstTranscriptUser).toMatchObject({
      type: "user",
      content: "Compare these screenshots [Image #1] [Image #2] [Image #3] [Image #4] [Image #5]",
      images: [
        { blobRef: expect.stringMatching(/^rejelly-blob:\/\/[a-f0-9]{64}$/) },
        { blobRef: expect.stringMatching(/^rejelly-blob:\/\/[a-f0-9]{64}$/) },
        { blobRef: expect.stringMatching(/^rejelly-blob:\/\/[a-f0-9]{64}$/) },
        { blobRef: expect.stringMatching(/^rejelly-blob:\/\/[a-f0-9]{64}$/) },
        { blobRef: expect.stringMatching(/^rejelly-blob:\/\/[a-f0-9]{64}$/) },
      ],
    });

    const compactModel = createMockModel();
    compactModel.sequence([
      {
        type: "text",
        content: "The image comparison can continue without the temporary files.",
        usage: { promptTokens: 25, completionTokens: 5, totalTokens: 30 },
      },
      {
        type: "text",
        content: "The user asked to compare five screenshots.",
        usage: { promptTokens: 30, completionTokens: 5, totalTokens: 35 },
      },
    ]);
    await runEvilJellyHost(
      createMemoryBindings(["Continue the comparison", "/compress", "/exit"]),
      {
        runControl: createInteractiveRunControl(),
        model: compactModel.adapter,
        sessionId: "image-lifecycle",
        sessionStartMode: "resumed",
        seedContext: firstResume?.messages,
        seedBudget: firstResume?.meta.budget,
        session: {
          enabled: true,
          appVersion: "1.0.0",
          sessionsRoot,
          blobRoot,
        },
      },
    );
    expect(compactModel.calls.count()).toBe(2);
    for (const call of compactModel.calls.all()) {
      expect(imageUrls(call.messages)).toHaveLength(5);
      expect(imageUrls(call.messages).every((url) => url.startsWith("data:image/"))).toBe(true);
    }

    const finalResume = await resumeSession(workspaceRoot, "image-lifecycle", {
      originator: "evil-jelly-cli",
      appVersion: "1.0.0",
      sessionsRoot,
      blobRoot,
    });
    const compactedImages = imageUrls(finalResume?.messages ?? []);
    expect(compactedImages.length).toBeGreaterThan(0);
    expect(compactedImages.length).toBeLessThan(5);
    expect(compactedImages.every((url) => url.startsWith("rejelly-blob://"))).toBe(true);
    const finalTranscriptUser = finalResume?.transcript?.find(
      (item): item is Extract<TranscriptItem, { type: "user" | "assistant" }> =>
        item.type === "user" && item.inputKind === "initial",
    );
    expect(finalTranscriptUser?.images).toHaveLength(5);

    const stored = await readSessionEvents(workspaceRoot, "image-lifecycle", { sessionsRoot });
    const initialUser = stored.events.find(
      (event) =>
        isKnownSessionEvent(event) &&
        event.type === "user_input_recorded" &&
        event.inputKind === "initial",
    );
    const compact = stored.events.find(
      (event) => isKnownSessionEvent(event) && event.type === "context_compacted",
    );
    const compactHistory =
      compact && isKnownSessionEvent(compact) && compact.type === "context_compacted"
        ? compact.replacementHistory
        : [];
    const initialUserMessage: Message | undefined =
      initialUser && isKnownSessionEvent(initialUser) && initialUser.type === "user_input_recorded"
        ? projectFrozenUserInputMessage(initialUser.input)
        : undefined;
    expect(imageUrls(initialUserMessage ? [initialUserMessage] : [])).toHaveLength(5);
    expect(imageUrls(compactHistory).length).toBeLessThan(5);
    expect(imageUrls(compactHistory).every((url) => url.startsWith("rejelly-blob://"))).toBe(true);
    const blobs = await fs.readdir(blobRoot);
    expect(blobs).toHaveLength(1);
    await expect(fs.readFile(path.join(blobRoot, blobs[0]!))).resolves.toEqual(imageBytes);
    const rawSession = await fs.readFile(
      resolveV3SessionPath(workspaceRoot, "image-lifecycle", { sessionsRoot }),
      "utf8",
    );
    expect(rawSession).toContain("rejelly-blob://");
    expect(rawSession).not.toContain("data:image/");
  });
});

function imageUrls(messages: readonly Message[]): string[] {
  return messages.flatMap((message) =>
    Array.isArray(message.content)
      ? message.content.flatMap((part) => (part.type === "image" ? [part.image.url] : []))
      : [],
  );
}
