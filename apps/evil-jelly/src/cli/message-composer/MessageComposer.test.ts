import { PassThrough } from "node:stream";
import { render } from "ink";
import { createElement } from "react";
import stripAnsi from "strip-ansi";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { textPromptDocument } from "../../shared/model/prompt/promptDocument";
import { MessageComposer } from "./MessageComposer";
import { resetComposerSession, useComposerSession } from "./session/composerSession";

const { setCursorPosition } = vi.hoisted(() => ({ setCursorPosition: vi.fn() }));
vi.mock("ink", async (original) => ({
  ...(await original<typeof import("ink")>()),
  useCursor: () => ({ setCursorPosition }),
}));

class Input extends PassThrough {
  isTTY = true;
  setRawMode() {
    return this;
  }
  ref() {
    return this;
  }
  unref() {
    return this;
  }
}

let instance: ReturnType<typeof render> | undefined;

afterEach(() => {
  instance?.unmount();

  resetComposerSession();
});

function renderComposer() {
  const stdin = new Input();
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true });
  const stderr = new PassThrough();
  onTestFinished(() => {
    stdin.destroy();
    stdout.destroy();
    stderr.destroy();
  });
  const submit = vi.fn();
  resetComposerSession();
  useComposerSession.getState().setBackgroundLineHandler(submit);
  let output = "";
  stdout.on("data", (chunk) => {
    output += stripAnsi(String(chunk));
  });
  instance = render(
    createElement(MessageComposer, {
      label: "❯",
      isAgentRunning: false,
      hasInterruptibleTask: () => false,
      onInterrupt: vi.fn(),
      onCycleMode: vi.fn(),
      onCommand: () => false,
      onNotice: vi.fn(),
      readClipboardImage: async () => ({ ok: false as const, message: "No image" }),
    }),
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  );
  const caretAt = async (x: number, y = 0) => {
    await vi.waitFor(() => {
      const source = setCursorPosition.mock.lastCall?.[0];
      expect(typeof source === "function" ? source() : source).toEqual({ x, y });
    });
  };
  return {
    stdin,
    caretAt,
    submit,
    read: () => output,
    clear: () => {
      output = "";
    },
  };
}

it("aligns the caret with pasted tabs and preserves them through collapse, editing, and expansion", async () => {
  const { stdin, caretAt, submit, read, clear } = renderComposer();
  const paste = (text: string) => stdin.write(`\u001b[200~${text}\u001b[201~`);
  const pasted = "\tfirst\n\tsecond\nthird\nfourth\nfifth\nsixth";

  await caretAt(2);
  paste(pasted);
  await caretAt(24); // Label + [Pasted text +6 lines].
  expect(read()).toContain("[Pasted text +6 lines]");
  await new Promise((resolve) => setTimeout(resolve, 150)); // Outside the paste-chunk merge window.
  clear();
  paste(" 中文\tmux");
  await caretAt(34);
  expect(read()).toContain("[Pasted text +6 lines] 中文  mux");
  expect(read()).not.toContain("\t");
  for (const x of [33, 32, 31, 29]) {
    stdin.write("\u001b[D");
    await caretAt(x);
  }
  stdin.write("!");
  await caretAt(30);
  stdin.write("\r");
  await vi.waitFor(() =>
    expect(submit).toHaveBeenCalledWith({
      document: [
        { type: "token", kind: "paste", text: pasted },
        { type: "text", text: " 中文!\tmux" },
      ],
      attachments: [],
    }),
  );

  await caretAt(2);
  paste(pasted);
  await caretAt(24);
  await new Promise((resolve) => setTimeout(resolve, 150));
  clear();
  paste(pasted); // Repeating the same paste expands the existing token.
  await caretAt(7, 5);
  expect(read()).toContain("❯   first");
  expect(read()).not.toContain("\t");
  stdin.write("\r");
  await vi.waitFor(() =>
    expect(submit).toHaveBeenLastCalledWith({
      document: textPromptDocument(pasted),
      attachments: [],
    }),
  );
});

it("keeps the caret on a continuation row after an exactly full draft", async () => {
  const { stdin, caretAt } = renderComposer();
  await caretAt(2);
  const full = `${"中".repeat(38)}ax`; // 78 cells after the two-cell prompt.
  stdin.write(full);
  await caretAt(2, 1);
  stdin.write("\u001b[A");
  await caretAt(2);
  stdin.write("\u001b[B");
  await caretAt(2, 1);
  stdin.write("y");
  await caretAt(5, 1); // Word wrapping moves the entire word "axy".
  stdin.write("\u007f");
  await caretAt(2, 1);
  stdin.write("\u007f");
  await caretAt(79);
});
