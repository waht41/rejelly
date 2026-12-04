import { afterEach, expect, it, vi } from "vitest";
import { useDecisionStore } from "../operator-decision/decisionStore";
import { createInteractiveRunControl } from "../unified-conversation/interactive/runControl";
import { createCliHostBindings } from "./cliBinding";

vi.mock("../interactive-shell/inkLifecycle", () => ({
  createInteractiveShell: () => ({
    suspendForExternalProcess: (run: () => unknown) => run(),
    clearScreen: () => {},
    dispose: () => {},
  }),
}));

afterEach(() => vi.restoreAllMocks());

function mountHost(isTTY: boolean) {
  const write = vi.fn(() => true);
  const stdout = vi.spyOn(process, "stdout", "get");
  stdout.mockReturnValue({ isTTY, write } as unknown as typeof process.stdout);
  try {
    const { bindings } = createCliHostBindings({
      version: "test",
      runControl: createInteractiveRunControl(),
    });
    return { bindings, write };
  } finally {
    stdout.mockRestore();
  }
}

it.each([true, false])("rings only for long turns or agent approvals (TTY=%s)", async (isTTY) => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { bindings, write } = mountHost(isTTY);
  bindings.onTranscriptTurn?.({ turnId: "task", status: "running", prompt: "Update a file" });

  // A picker the operator opened is not an agent approval, even during a turn.
  const choice = bindings.requestChoice({
    message: "Resume which session?",
    options: [{ key: "x", label: "Cancel", value: "" }],
    cancelValue: "",
  });
  await vi.waitFor(() => expect(useDecisionStore.getState().decision.type).toBe("choice"));
  expect(write).not.toHaveBeenCalled();
  useDecisionStore.getState().cancelChoice();
  await expect(choice).resolves.toBe("");

  await expect(
    bindings.confirmTool({ type: "shell_command", command: "git status" }),
  ).resolves.toEqual({ action: "accept" });
  expect(write).not.toHaveBeenCalled();

  const approval = bindings.confirmTool({
    type: "fs_write",
    kind: "edit",
    filePath: "file.txt",
    unifiedDiff: "test diff",
    proposedContent: "updated content",
  });
  await vi.waitFor(() => expect(useDecisionStore.getState().decision.type).toBe("choice"));
  expect(write.mock.calls).toEqual(isTTY ? [["\x07"]] : []);
  useDecisionStore.getState().submitChoice("accept");
  await expect(approval).resolves.toEqual({ action: "accept" });

  now = 6_000;
  bindings.onTranscriptTurn?.({ turnId: "task", status: "running", hasProgress: true });
  now = 10_000;
  bindings.onTranscriptTurn?.({ turnId: "task", status: "completed", answer: "Done" });
  bindings.onTranscriptTurn?.({ turnId: "task", status: "completed" });
  expect(write.mock.calls).toEqual(isTTY ? [["\x07"], ["\x07"]] : []);
});

it("does not ring for a quick completion or a user interruption", () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const { bindings, write } = mountHost(true);
  bindings.onTranscriptTurn?.({ turnId: "quick", status: "running" });
  now = 9_999;
  bindings.onTranscriptTurn?.({ turnId: "quick", status: "completed" });
  bindings.onTranscriptTurn?.({ turnId: "cancelled", status: "running" });
  now = 30_000;
  bindings.onTranscriptTurn?.({ turnId: "cancelled", status: "interrupted" });
  expect(write).not.toHaveBeenCalled();
});
