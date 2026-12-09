import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PromptInput, textPromptInput } from "../../shared/model/prompt/promptInput";
import {
  createSubmissionDispatcher,
  resetSubmissionDispatch,
  type SubmissionDispatchPorts,
  setRunningCommandHandler,
} from "./dispatcher";
import { getPendingSubmissions } from "./pendingSubmissions";
import { drainSteers, enqueueSteer } from "./steerQueue";

function createPorts() {
  const restored: PromptInput[] = [];
  const logs: string[] = [];
  const phases: string[] = [];
  const exits: string[] = [];
  const aborts: string[] = [];
  const ports: SubmissionDispatchPorts = {
    interruptTask: () => "interrupted",
    requestExit: () => exits.push("exit"),
    requestRunAbort: (reason) => {
      aborts.push(reason);
      return true;
    },
    restoreDraft: (draft) => restored.push(draft),
    logSystem: (message) => logs.push(message),
    setInputPhase: (phase) => phases.push(phase),
  };
  return { ports, restored, logs, phases, exits, aborts };
}

describe("submission dispatcher", () => {
  const roots: string[] = [];
  beforeEach(() => resetSubmissionDispatch());
  afterEach(async () => {
    resetSubmissionDispatch();
    await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
  });

  it("delivers an idle submission as the awaited main input", async () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const pending = dispatcher.getInput();

    dispatcher.submit(textPromptInput("hello"));

    await expect(pending).resolves.toEqual(textPromptInput("hello"));
  });

  it("buffers working submissions as ordered steers and carries them into main input", async () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    dispatcher.submit(textPromptInput("first steer"));
    dispatcher.submit(textPromptInput("second steer"));

    await expect(dispatcher.getInput()).resolves.toEqual(textPromptInput("first steer"));
    await expect(dispatcher.getInput()).resolves.toEqual(textPromptInput("second steer"));
  });

  it("restores buffered steers and interrupts on stop", () => {
    const { ports, restored, logs } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    enqueueSteer(textPromptInput("queued steer"));

    dispatcher.submit(textPromptInput("/stop"));

    expect(restored).toEqual([textPromptInput("queued steer")]);
    expect(logs).toEqual(["interrupted"]);
  });

  it("requests run exit for a background exit submission", () => {
    const { ports, exits, aborts } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.submit(textPromptInput("/exit"));

    expect(exits).toEqual(["exit"]);
    expect(aborts).toEqual(["Stopped by user (exit)"]);
  });

  it("queues startup slash commands until the first main input request", async () => {
    const { ports, exits, aborts, logs } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports, { initiallyAwaitingInput: true });

    dispatcher.submit(textPromptInput("/status"));

    expect(exits).toEqual([]);
    expect(aborts).toEqual([]);
    expect(logs).toEqual([]);
    await expect(dispatcher.getInput()).resolves.toEqual(textPromptInput("/status"));
  });

  it.each([
    "/** comment */",
    "// comment",
    "/path/to/file",
    "/foo/",
    "/status later",
  ])("routes leading-slash text as an ordinary steer: %s", async (text) => {
    const { ports, logs } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.submit(textPromptInput(text));

    expect(logs).toEqual([]);
    await expect(dispatcher.getInput()).resolves.toEqual(textPromptInput(text));
  });

  it("executes registered safe commands without placing them in the model steer queue", () => {
    const { ports, logs } = createPorts();
    const handler = vi.fn((commandText: string) => commandText === "/status");
    setRunningCommandHandler(handler);
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.submit(textPromptInput("/status"));

    expect(handler).toHaveBeenCalledWith("/status");
    expect(drainSteers()).toEqual([]);
    expect(getPendingSubmissions()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("continues to reject session-control commands while the agent is running", () => {
    const { ports, logs } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.submit(textPromptInput("/clear"));
    dispatcher.submit(textPromptInput("/resume session-1"));
    dispatcher.submit(textPromptInput("/compress"));
    dispatcher.submit(textPromptInput("/continue"));

    expect(logs).toEqual([
      "/clear is not available while the agent is running.",
      "/resume session-1 is not available while the agent is running.",
      "/compress is not available while the agent is running.",
      "/continue is not available while the agent is running.",
    ]);
  });

  it("does not route a rich document as a local command", async () => {
    const { ports, logs } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const rich: PromptInput = {
      document: [
        { type: "text", text: "/stop " },
        { type: "token", kind: "paste", text: "payload" },
      ],
      attachments: [],
    };

    dispatcher.submit(rich);

    await expect(dispatcher.getInput()).resolves.toEqual(rich);
    expect(logs).toEqual([]);
  });

  it("cancels a pending input and restores queued steers", async () => {
    const { ports, restored } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const pending = dispatcher.getInput();
    enqueueSteer(textPromptInput("queued steer"));

    expect(dispatcher.cancel("cancelled")).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "cancelled" });
    expect(restored).toEqual([textPromptInput("queued steer")]);
  });

  it("restores queued rich inputs without flattening paste or attachment tokens", () => {
    const { ports, restored } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const rich: PromptInput = {
      document: [
        { type: "token", kind: "paste", text: "one\ntwo\nthree\nfour\nfive\nsix" },
        { type: "text", text: " " },
        { type: "token", kind: "file", attachmentId: "file-1" },
      ],
      attachments: [{ id: "file-1", kind: "file", path: "src/a.ts" }],
    };
    enqueueSteer(rich);

    dispatcher.submit(textPromptInput("/stop"));

    expect(restored).toEqual([rich]);
  });

  it("remaps colliding attachment ids when multiple rich steers become one draft", () => {
    const { ports, restored } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const steer = (path: string): PromptInput => ({
      document: [{ type: "token", kind: "file", attachmentId: "file-1" }],
      attachments: [{ id: "file-1", kind: "file", path }],
    });
    enqueueSteer(steer("src/a.ts"));
    enqueueSteer(steer("src/b.ts"));

    dispatcher.submit(textPromptInput("/stop"));

    expect(restored[0]?.document).toEqual([
      { type: "token", kind: "file", attachmentId: "file-1" },
      { type: "text", text: "\n" },
      { type: "token", kind: "file", attachmentId: "file-1:1:1" },
    ]);
    expect(restored[0]?.attachments.map((attachment) => attachment.id)).toEqual([
      "file-1",
      "file-1:1:1",
    ]);
  });

  it("releases composer-owned images when an unconsumed queue is reset", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "evil-dispatch-cleanup-"));
    roots.push(root);
    const imagePath = path.join(root, "clipboard.png");
    await fs.writeFile(imagePath, "image");
    enqueueSteer({
      document: [{ type: "token", kind: "image", attachmentId: "image-1" }],
      attachments: [
        {
          id: "image-1",
          kind: "image",
          path: imagePath,
          mimeType: "image/png",
          ownership: "composer_temp",
        },
      ],
    });

    resetSubmissionDispatch();

    await vi.waitFor(async () => {
      await expect(fs.access(imagePath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("wakes an idle getNextEvent immediately on scheduled wakeup", async () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);
    const pending = dispatcher.getNextEvent();

    const wakeup = {
      kind: "scheduled_wakeup" as const,
      scheduleId: "sch_1234abcd",
      label: "Check training",
      triggerKind: "after" as const,
      prompt: "Read train.log",
      runNumber: 1,
      maxRuns: 1,
      final: true,
      firedAtIso: "2026-12-06T20:00:00+08:00",
    };
    dispatcher.enqueueWakeup(wakeup);

    await expect(pending).resolves.toEqual(wakeup);
  });

  it("prioritizes user input over queued wakeups and coalesces repeated fires for the same schedule", async () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.enqueueWakeup({
      kind: "scheduled_wakeup",
      scheduleId: "sch_1111aaaa",
      label: "Poll",
      triggerKind: "cron",
      prompt: "Check 1",
      runNumber: 1,
      maxRuns: 5,
      final: false,
      firedAtIso: "2026-12-06T20:00:00+08:00",
    });
    dispatcher.enqueueWakeup({
      kind: "scheduled_wakeup",
      scheduleId: "sch_1111aaaa",
      label: "Poll",
      triggerKind: "cron",
      prompt: "Check 1",
      runNumber: 2,
      maxRuns: 5,
      final: false,
      firedAtIso: "2026-12-06T20:05:00+08:00",
    });
    dispatcher.submit(textPromptInput("user priority"));

    const first = await dispatcher.getNextEvent();
    expect(first).toEqual({ kind: "user_input", input: textPromptInput("user priority") });

    const second = await dispatcher.getNextEvent();
    expect(second).toMatchObject({
      kind: "scheduled_wakeup",
      scheduleId: "sch_1111aaaa",
      runNumber: 2,
      coalescedCount: 2,
    });
  });

  it("clears pending wakeups cleanly across session boundaries", async () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.enqueueWakeup({
      kind: "scheduled_wakeup",
      scheduleId: "sch_9999ffff",
      label: "Old session",
      triggerKind: "after",
      prompt: "Stale",
      runNumber: 1,
      maxRuns: 1,
      final: true,
      firedAtIso: "2026-12-06T20:00:00+08:00",
    });
    dispatcher.clearPendingWakeups();

    const pending = dispatcher.getNextEvent();
    dispatcher.submit(textPromptInput("fresh"));
    await expect(pending).resolves.toEqual({ kind: "user_input", input: textPromptInput("fresh") });
  });

  it("drains queued wakeups atomically for mid-turn injection", () => {
    const { ports } = createPorts();
    const dispatcher = createSubmissionDispatcher(ports);

    dispatcher.enqueueWakeup({
      kind: "scheduled_wakeup",
      scheduleId: "sch_midturn1",
      label: "Busy timer",
      triggerKind: "after",
      prompt: "Check command status",
      runNumber: 1,
      maxRuns: 1,
      final: true,
      firedAtIso: "2026-12-07T17:37:42+08:00",
    });

    const firstDrain = dispatcher.drainPendingWakeups();
    expect(firstDrain).toHaveLength(1);
    expect(firstDrain[0]?.scheduleId).toBe("sch_midturn1");
    expect(dispatcher.drainPendingWakeups()).toEqual([]);
  });
});
