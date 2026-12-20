import { describe, expect, it } from "vitest";
import {
  recordAppliedToolDiff,
  runWithToolDetailSlot,
  setActiveToolCall,
  takeActiveToolApproval,
  takeActiveToolDetail,
} from "../../shared/tool-observation/invocationContext";
import { resetOutputSession, useOutputStore } from "../conversation-display/useOutputStore";
import { useDecisionStore } from "../operator-decision/decisionStore";
import { resetOperatorDecisionSession } from "../operator-decision/operatorDecision";
import { createToolApproval } from "./createToolApproval";

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function resetCliStores(): void {
  resetOperatorDecisionSession();
  resetOutputSession();
}

describe("createToolApproval", () => {
  it.each([
    ["accept", "once", "read"],
    ["accept_session", "session", "scan"],
    ["accept_always", "always", "write"],
  ] as const)("offers four scope choices for outside %s approval", async (selected, scope, access) => {
    resetCliStores();
    const pending = createToolApproval()({
      type: "fs_outside_access",
      access,
      targetPath: "outside/a.md",
      grantRoot: "outside",
    });
    await flushMicrotasks();
    const prompt = useDecisionStore.getState().decision;
    expect(prompt).toMatchObject({
      type: "choice",
      message: expect.stringContaining(
        `Allow ${access === "write" ? "read/write" : "read"} access outside this workspace?`,
      ),
      options: [
        { key: "y", label: "Allow once", value: "accept" },
        { key: "s", label: "Allow for this session", value: "accept_session" },
        { key: "A", label: "Always allow for this project", value: "accept_always" },
        { key: "n", label: "Deny", value: "reject" },
      ],
    });
    if (prompt.type === "choice") {
      expect(prompt.message).toContain("Directory: outside\nRequested path: outside/a.md");
      expect(prompt.message).toContain("Session and always grants include subdirectories.");
      expect(prompt.message.includes("Deleting directories still requires confirmation.")).toBe(
        access === "write",
      );
      expect(
        prompt.message.includes("Includes reading files, listing directories, and searching."),
      ).toBe(access !== "write");
    }
    useDecisionStore.getState().submitChoice(selected);
    await expect(pending).resolves.toEqual({
      action: "accept",
      scope,
      fileAccess: access === "write" ? "read-write" : "read",
    });
  });

  it("offers a distinct session-only repository choice without changing directory shortcuts", async () => {
    resetCliStores();
    const pending = createToolApproval()({
      type: "fs_outside_access",
      access: "write",
      targetPath: "repo/src/a.ts",
      grantRoot: "repo/src",
      repositoryRoot: "repo",
    });
    await flushMicrotasks();
    const prompt = useDecisionStore.getState().decision;
    expect(prompt).toMatchObject({
      type: "choice",
      message: expect.stringContaining("Directory: repo/src\nRepository: repo\n"),
      options: [
        { key: "y" },
        { key: "s", value: "accept_session" },
        { key: "g", value: "accept_repository" },
        { key: "A", value: "accept_always" },
        { key: "n" },
      ],
    });
    useDecisionStore.getState().submitChoice("accept_repository");
    await expect(pending).resolves.toEqual({
      action: "accept",
      scope: "session",
      repository: true,
      fileAccess: "read-write",
    });
  });

  it("denies outside access without repeating the requested directory", async () => {
    resetCliStores();
    const pending = createToolApproval()({
      type: "fs_outside_access",
      access: "read",
      targetPath: "outside",
      grantRoot: "outside",
    });
    await flushMicrotasks();
    const prompt = useDecisionStore.getState().decision;
    expect(prompt).toMatchObject({ type: "choice" });
    if (prompt.type === "choice") {
      expect(prompt.message).toContain("Directory: outside");
      expect(prompt.message).not.toContain("Requested path:");
    }
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("serializes concurrent confirmations so retry feedback cannot orphan an earlier prompt", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval();

    const first = confirmWrite({
      type: "fs_write",
      kind: "edit",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject", "retry"],
    });
    const second = confirmWrite({
      type: "fs_write",
      kind: "edit",
      filePath: "b.ts",
      unifiedDiff: "--- b.ts\n+++ b.ts\n@@\n-old\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject", "retry"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: "Allow edit a.ts?",
    });

    useDecisionStore.getState().submitChoice("retry");
    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "text",
      label: "Review comments: ",
    });

    useDecisionStore.getState().submitText("please adjust this change");
    await expect(first).resolves.toEqual({
      action: "retry",
      feedback: "please adjust this change",
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: "Allow edit b.ts?",
    });

    useDecisionStore.getState().submitChoice("accept");
    await expect(second).resolves.toEqual({ action: "accept" });
  });

  it("enables session-wide auto-allow after selecting accept_all_session", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval();

    const first = confirmWrite({
      type: "fs_write",
      kind: "edit",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: "Allow edit a.ts?",
    });
    useDecisionStore.getState().submitChoice("accept_all_session");
    await expect(first).resolves.toEqual({ action: "accept" });

    const second = confirmWrite({
      type: "fs_write",
      kind: "create",
      filePath: "b.ts",
      unifiedDiff: "--- /dev/null\n+++ b.ts\n@@\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject"],
    });
    await expect(second).resolves.toEqual({ action: "accept" });
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("supports initial auto-allow policy by kind", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({
      initialAutoAllow: { delete: true },
    });

    const result = await confirmWrite({
      type: "fs_write",
      kind: "delete",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ /dev/null\n@@\n-old\n",
      proposedContent: "",
      supportedActions: ["accept", "reject"],
    });
    expect(result).toEqual({ action: "accept" });
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("auto mode accepts fs writes of every kind without prompting", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({ getMode: () => "auto" });

    const created = await confirmWrite({
      type: "fs_write",
      kind: "create",
      filePath: "a.ts",
      unifiedDiff: "--- /dev/null\n+++ a.ts\n@@\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject"],
    });
    const edited = await confirmWrite({
      type: "fs_write",
      kind: "edit",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject"],
    });
    const deleted = await confirmWrite({
      type: "fs_write",
      kind: "delete",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ /dev/null\n@@\n-old\n",
      proposedContent: "",
      supportedActions: ["accept", "reject"],
    });

    expect(created).toEqual({ action: "accept" });
    expect(edited).toEqual({ action: "accept" });
    expect(deleted).toEqual({ action: "accept" });
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("reviews recursive directory deletes even in auto mode with a session write policy", async () => {
    resetCliStores();
    const pending = createToolApproval({
      getMode: () => "auto",
      initialAutoAllow: { delete: true },
    })({
      type: "fs_write",
      kind: "delete",
      filePath: "directory",
      recursiveDelete: true,
      unifiedDiff: "delete directory",
      proposedContent: "",
    });
    await flushMicrotasks();
    const decision = useDecisionStore.getState().decision;
    expect(decision).toMatchObject({ type: "choice" });
    if (decision.type === "choice")
      expect(decision.options.some((option) => option.value === "accept_all_session")).toBe(false);
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("keeps user settings reviews one-off despite auto mode and session-wide write acceptance", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({
      getMode: () => "auto",
      initialAutoAllow: { create: true, edit: true, delete: true },
    });
    for (const kind of ["create", "edit", "delete"] as const) {
      const pending = confirmWrite({
        type: "fs_write",
        kind,
        filePath: "settings.jsonc",
        userSettings: true,
        unifiedDiff: "settings diff",
        proposedContent: "{}",
        supportedActions: ["accept", "reject", "edit", "retry"],
      });
      await flushMicrotasks();
      expect(useDecisionStore.getState().decision).toMatchObject({
        type: "choice",
        options: [
          { key: "y", label: "Allow once", value: "accept" },
          { key: "n", label: "Deny", value: "reject" },
        ],
      });
      useDecisionStore.getState().submitChoice("accept");
      await expect(pending).resolves.toEqual({ action: "accept" });
    }
  });

  it("normal mode still confirms fs writes", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({ getMode: () => "normal" });

    const pending = confirmWrite({
      type: "fs_write",
      kind: "edit",
      filePath: "a.ts",
      unifiedDiff: "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n",
      proposedContent: "new\n",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: "Allow edit a.ts?",
    });
    // The reviewed diff is committed to scrollback history, not the transient view.
    expect(useOutputStore.getState().history).toContainEqual(
      expect.objectContaining({
        type: "diff",
        diff: {
          text: "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n",
          captionTitle: "Proposed changes",
        },
      }),
    );
    expect(useDecisionStore.getState().view).toEqual({ type: "none" });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("records fs write diffs for tool transcript detail", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({ getMode: () => "normal" });
    const diff = "--- a.ts\n+++ a.ts\n@@\n-old\n+new\n";

    await runWithToolDetailSlot(async () => {
      const pending = confirmWrite({
        type: "fs_write",
        kind: "edit",
        filePath: "a.ts",
        unifiedDiff: diff,
        proposedContent: "new\n",
        reviewCaption: "Batch edit across 1 files",
        supportedActions: ["accept", "reject"],
      });

      await flushMicrotasks();
      expect(takeActiveToolDetail()).toEqual({
        type: "diff",
        text: diff,
        caption: "Batch edit across 1 files",
        phase: "proposed",
        presentation: "expanded",
      });

      useDecisionStore.getState().submitChoice("accept");
      await expect(pending).resolves.toEqual({ action: "accept" });
    });
  });

  it("marks auto-allowed diffs for inline display only after they are applied", async () => {
    resetCliStores();
    const confirmWrite = createToolApproval({ getMode: () => "auto" });
    const proposed = "--- a.ts\n+++ a.ts\n@@\n-old\n+proposed\n";
    const applied = "--- a.ts\n+++ a.ts\n@@\n-old\n+applied\n";

    await runWithToolDetailSlot(async () => {
      await expect(
        confirmWrite({
          type: "fs_write",
          kind: "edit",
          filePath: "a.ts",
          unifiedDiff: proposed,
          proposedContent: "proposed\n",
        }),
      ).resolves.toEqual({ action: "accept" });

      recordAppliedToolDiff({ text: applied });
      expect(takeActiveToolDetail()).toEqual({
        type: "diff",
        text: applied,
        phase: "applied",
        presentation: "inline",
      });
    });
  });

  it("enables shell prefix auto-allow for later commands in this session", async () => {
    resetCliStores();
    const confirmTool = createToolApproval();

    const first = confirmTool({
      type: "shell_command",
      command: "pnpm test src/domains/workspace/write/WriteTools.test.ts",
      cwd: "apps/evil-jelly",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
    });
    useDecisionStore.getState().submitChoice("accept_shell_prefix");
    await expect(first).resolves.toEqual({ action: "accept" });

    const second = confirmTool({
      type: "shell_command",
      command: "pnpm test src/cli/bindings/hostBindings.test.ts",
      cwd: "apps/evil-jelly",
      supportedActions: ["accept", "reject"],
    });
    await expect(second).resolves.toEqual({ action: "accept" });
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("marks a safe shell command as host policy in any mode (incl. normal)", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "normal" });
    const call = useOutputStore.getState().beginTool({
      toolName: "run_command",
      summary: "[Tools] git status",
    });

    const approval = await runWithToolDetailSlot(async () => {
      setActiveToolCall(call);
      await expect(
        confirmTool({
          type: "shell_command",
          command: "git status",
          supportedActions: ["accept", "reject"],
        }),
      ).resolves.toEqual({ action: "accept" });
      return takeActiveToolApproval();
    });

    expect(approval).toEqual({ mode: "policy", basis: "read_only" });
    expect(useOutputStore.getState().runningTools[0]?.approval).toEqual(approval);
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("auto mode accepts a confirm-tier command declared reversible", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });

    const result = await confirmTool({
      type: "shell_command",
      command: "pnpm test",
      declaredSafety: "reversible",
      reason: "Runs the test suite without modifying source files.",
      supportedActions: ["accept", "reject"],
    });

    expect(result).toEqual({ action: "accept" });
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "idle" });
  });

  it("attaches each parallel shell reason to its own tool instead of logging notices", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });
    const first = useOutputStore.getState().beginTool({
      toolName: "run_command",
      summary: "[Tools] first",
    });
    const second = useOutputStore.getState().beginTool({
      toolName: "run_command",
      summary: "[Tools] second",
    });

    const approve = (
      call: typeof first,
      declaredSafety: "read_only" | "reversible",
      reason: string,
    ) =>
      runWithToolDetailSlot(async () => {
        setActiveToolCall(call);
        await confirmTool({
          type: "shell_command",
          command: "pnpm test",
          declaredSafety,
          reason,
          supportedActions: ["accept", "reject"],
        });
        return takeActiveToolApproval();
      });

    const approvals = await Promise.all([
      approve(first, "read_only", "Inspect the first policy."),
      approve(second, "reversible", "Update the second policy."),
    ]);

    expect(approvals).toEqual([
      { mode: "auto", basis: "read_only", reason: "Inspect the first policy." },
      { mode: "auto", basis: "reversible", reason: "Update the second policy." },
    ]);
    expect(useOutputStore.getState().runningTools.map((tool) => tool.approval)).toEqual(approvals);
    expect(useOutputStore.getState().history).toEqual([]);
  });

  it("still names the target in a filesystem auto-allow notice", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });

    await confirmTool({
      type: "fs_write",
      kind: "edit",
      filePath: "src/a.ts",
      unifiedDiff: "--- a\n+++ b\n@@\n-old\n+new\n",
      proposedContent: "new",
    });

    const notice = useOutputStore
      .getState()
      .history.find((turn) => turn.type === "system" && turn.content.includes("[Auto-allowed]"));
    // Paths are short and there is no reason field to carry the line on its own.
    expect(notice?.type === "system" ? notice.content : "").toContain("src/a.ts");
  });

  it("still shows the full command in the interactive confirmation", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "normal" });
    const command = `rm -rf ${"nested/dir/".repeat(40)}build`;

    const pending = confirmTool({
      type: "shell_command",
      command,
      declaredSafety: "read_only",
      reason: "why",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    const prompt = useDecisionStore.getState().decision;
    // Approving something you cannot fully read is the one case where the
    // untruncated command matters.
    expect(prompt.type === "choice" ? prompt.message : "").toContain(command);
    useDecisionStore.getState().submitChoice("reject");
    await pending;
  });

  it("normal mode still confirms a confirm-tier command even when declared reversible", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "normal" });

    const pending = confirmTool({
      type: "shell_command",
      command: "pnpm test",
      declaredSafety: "reversible",
      reason: "Runs the test suite without modifying source files.",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message:
        "Run shell command in workspace root?\n⚠ Runs the test suite without modifying source files.\n> pnpm test",
    });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("attaches an accepted manual shell reason to the active tool", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "normal" });
    const call = useOutputStore.getState().beginTool({
      toolName: "run_command",
      summary: "[Tools] pnpm test",
    });

    const approval = await runWithToolDetailSlot(async () => {
      setActiveToolCall(call);
      const pending = confirmTool({
        type: "shell_command",
        command: "pnpm test",
        declaredSafety: "reversible",
        reason: "Run the package tests.",
        supportedActions: ["accept", "reject"],
      });
      await flushMicrotasks();
      useDecisionStore.getState().submitChoice("accept");
      await expect(pending).resolves.toEqual({ action: "accept" });
      return takeActiveToolApproval();
    });

    expect(approval).toEqual({
      mode: "manual",
      basis: "reversible",
      reason: "Run the package tests.",
    });
    expect(useOutputStore.getState().runningTools[0]?.approval).toEqual(approval);
  });

  it("never auto-runs a block-tier command even when declared read-only", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });

    const pending = confirmTool({
      type: "shell_command",
      command: "rm -rf dist",
      declaredSafety: "read_only",
      reason: "Incorrect model declaration should not bypass host policy.",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message:
        "Run shell command in workspace root?\n⚠ Incorrect model declaration should not bypass host policy.\n> rm -rf dist",
    });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("shows the model's declared reason in the shell command prompt when provided", async () => {
    resetCliStores();
    const confirmTool = createToolApproval();

    const pending = confirmTool({
      type: "shell_command",
      command: "pnpm run build",
      reason: "writes output files to dist/",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message:
        "Run shell command in workspace root?\n⚠ writes output files to dist/\n> pnpm run build",
    });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("never auto-allows shell commands containing control operators", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({
      initialShellAutoAllowPrefixes: ["pnpm test"],
    });

    const pending = confirmTool({
      type: "shell_command",
      command: "pnpm test && echo hacked",
      cwd: "apps/evil-jelly",
      supportedActions: ["accept", "reject"],
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: "Run shell command in apps/evil-jelly?\n> pnpm test && echo hacked",
    });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("prompts with structured MCP identity and arguments", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "normal" });

    const pending = confirmTool({
      type: "mcp_call",
      tool: { serverId: "docs", nativeToolName: "read" },
      configFingerprint: "a".repeat(64),
      toolSchemaFingerprint: "b".repeat(64),
      autoApprovedByPolicy: false,
      arguments: { path: "guide.md" },
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: 'Allow MCP tool docs/read?\nArguments:\n{\n  "path": "guide.md"\n}',
      options: expect.arrayContaining([
        expect.objectContaining({ value: "accept_session" }),
        expect.objectContaining({ value: "accept_always" }),
      ]),
    });
    useDecisionStore.getState().submitChoice("accept");
    await expect(pending).resolves.toEqual({ action: "accept", scope: "once" });
  });

  it("auto-allows every MCP tool call without creating a session grant", async () => {
    resetCliStores();
    let mode: "auto" | "normal" = "auto";
    const confirmTool = createToolApproval({ getMode: () => mode });

    await expect(
      confirmTool({
        type: "mcp_call",
        tool: { serverId: "docs", nativeToolName: "read" },
        configFingerprint: "a".repeat(64),
        toolSchemaFingerprint: "b".repeat(64),
        autoApprovedByPolicy: false,
        arguments: { path: "guide.md" },
      }),
    ).resolves.toEqual({ action: "accept", scope: "once" });
    expect(useDecisionStore.getState().decision).toEqual({ type: "idle" });

    mode = "normal";
    const pending = confirmTool({
      type: "mcp_call",
      tool: { serverId: "docs", nativeToolName: "read" },
      configFingerprint: "a".repeat(64),
      toolSchemaFingerprint: "b".repeat(64),
      autoApprovedByPolicy: false,
      arguments: { path: "guide.md" },
    });
    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({ type: "choice" });
    useDecisionStore.getState().submitChoice("reject");
    await expect(pending).resolves.toEqual({ action: "reject" });
  });

  it("prompts for session MCP access with the host-owned fingerprint", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });

    const pending = confirmTool({
      type: "mcp_access",
      serverId: "typescript",
      source: "workspace",
      configFingerprint: "f".repeat(64),
      requiresTrust: true,
      reason: "Find symbol references",
    });

    await flushMicrotasks();
    expect(useDecisionStore.getState().decision).toMatchObject({
      type: "choice",
      message: expect.stringContaining("Allow MCP server typescript?"),
      options: expect.arrayContaining([expect.objectContaining({ value: "accept_always" })]),
    });
    expect(useDecisionStore.getState().decision).toMatchObject({
      message: expect.stringContaining("Find symbol references"),
    });
    useDecisionStore.getState().submitChoice("accept");
    await expect(pending).resolves.toEqual({ action: "accept", scope: "session" });
  });

  it("auto-selects an already trusted MCP server for the current session", async () => {
    resetCliStores();
    const confirmTool = createToolApproval({ getMode: () => "auto" });

    await expect(
      confirmTool({
        type: "mcp_access",
        serverId: "typescript",
        source: "user",
        configFingerprint: "f".repeat(64),
        requiresTrust: false,
      }),
    ).resolves.toEqual({ action: "accept", scope: "session" });
    expect(useDecisionStore.getState().decision).toEqual({ type: "idle" });
  });
});
