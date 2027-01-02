import type { Message } from "@rejelly/core";
import { expect, it } from "vitest";
import { measureContext } from "./context";

it("counts a restored prefix once and keeps unexplained provider input separate", () => {
  const prefix: Message[] = [
    { role: "system", content: "System rules" },
    { role: "user", content: "<persistent-memory>user authored text</persistent-memory>" },
  ];
  const context = measureContext(
    {
      messages: [...prefix, { role: "assistant", content: "Done" }],
      anchor: { promptTokens: 100, messages: prefix },
    },
    new Map([["read_file", 30]]),
  );
  expect(context.used).toBe(101);
  expect(context.base.has("Memory")).toBe(false);
  expect(context.task.get("User")).toBeGreaterThan(0);
  expect(context.unattributed).toBeGreaterThan(0);
  expect(context.baseTokens + context.taskTokens + context.unattributed).toBe(101);
});

it("balances scaled tool details against the provider total without shrinking later estimates", () => {
  const messages: Message[] = [
    { role: "tool", tool_call_id: "read", content: "A long tool result" },
  ];
  const scaled = measureContext(
    { messages, anchor: { messages, promptTokens: 11 } },
    new Map([
      ["one", 10],
      ["two", 11],
    ]),
  );
  expect(scaled.unattributed).toBe(0);
  expect(scaled.baseTokens + scaled.taskTokens).toBe(11);
  expect(scaled.results.get("Other")).toBe(scaled.taskTokens);
  expect([...scaled.definitions!.values()].reduce((sum, n) => sum + n, 0)).toBe(scaled.baseTokens);
  expect(measureContext({ messages: [] }, scaled.schemas).baseTokens).toBe(21);
});
