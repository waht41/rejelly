import type { JsonObject, Message } from "@rejelly/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ResponseParams } from "../index";
import { createOpenAIAdapter, toOpenAIResponseInput } from "../index";

const mocks = vi.hoisted(() => ({ create: vi.fn(), requestId: null as string | null }));

vi.mock("openai", () => ({
  default: class {
    baseURL = "https://mock.test/v1";
    chat = { completions: { create: vi.fn() } };
    responses = {
      create: (...args: unknown[]) => ({
        withResponse: async () => ({
          data: await mocks.create(...args),
          response: { status: 200 },
          request_id: mocks.requestId,
        }),
      }),
    };
  },
  APIError: class APIError extends Error {},
}));

function response(overrides: Record<string, unknown> = {}) {
  return {
    id: "resp_1",
    object: "response",
    created_at: 1,
    output_text: "answer",
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    model: "test-model",
    output: [],
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: "auto",
    tools: [],
    top_p: null,
    background: false,
    conversation: null,
    max_output_tokens: null,
    previous_response_id: null,
    prompt: null,
    reasoning: null,
    safety_identifier: null,
    service_tier: "default",
    status: "completed",
    text: { format: { type: "text" } },
    truncation: "disabled",
    usage: {
      input_tokens: 10,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 3 },
      total_tokens: 15,
    },
    user: null,
    ...overrides,
  };
}

async function* events(...items: Record<string, unknown>[]) {
  for (const item of items) yield item;
}

async function drain(adapter: ReturnType<typeof createOpenAIAdapter>, messages: Message[] = []) {
  const result = [];
  for await (const event of adapter.stream(messages)) result.push(event);
  return result;
}

describe("OpenAI Responses adapter", () => {
  beforeEach(() => {
    mocks.create.mockReset();
    mocks.requestId = null;
  });

  it("keeps model provider optional while using a stable adapter state owner", async () => {
    mocks.create.mockImplementation(() =>
      events({ type: "response.completed", response: response(), sequence_number: 1 }),
    );
    const adapter = createOpenAIAdapter({ api: "responses", modelId: "test-model" });
    const result = await drain(adapter, [{ role: "user", content: "hi" }]);

    expect(adapter.provider).toBeUndefined();
    expect(result.find((event) => event.type === "state")).toMatchObject({
      state: { kind: "@rejelly/adapter-openai/responses" },
    });
    expect(result.find((event) => event.type === "state")).not.toHaveProperty(
      "state.payload.provider",
    );
  });

  it("streams reasoning, text, usage, durable output state, and finish without waiting for DONE", async () => {
    const output: JsonObject[] = [
      {
        id: "rs_1",
        type: "reasoning",
        status: "completed",
        summary: [{ type: "summary_text", text: "thought" }],
        encrypted_content: "opaque",
      },
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "answer", annotations: [] }],
      },
    ];
    const completed = response({ output });
    mocks.create.mockImplementation(() =>
      events(
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "rs_1",
          output_index: 0,
          summary_index: 0,
          delta: "thought",
          sequence_number: 1,
        },
        {
          type: "response.output_text.delta",
          item_id: "msg_1",
          output_index: 1,
          content_index: 0,
          delta: "answer",
          logprobs: [],
          sequence_number: 2,
        },
        { type: "response.completed", response: completed, sequence_number: 3 },
      ),
    );

    const adapter = createOpenAIAdapter({
      api: "responses",
      modelId: "test-model",
      provider: "openrouter",
    });
    const result = await drain(adapter, [{ role: "user", content: "hi" }]);

    expect(result).toEqual([
      { type: "reasoning", content: "thought" },
      { type: "text", content: "answer" },
      {
        type: "usage",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          details: { cacheReadTokens: 2, reasoningTokens: 3 },
        },
      },
      {
        type: "state",
        state: {
          kind: "@rejelly/adapter-openai/responses",
          version: 1,
          payload: {
            protocol: "responses",
            endpoint: "https://mock.test/v1",
            provider: "openrouter",
            responseId: "resp_1",
            outputItems: output,
          },
        },
      },
      {
        type: "finish",
        finishReason: "stop",
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          details: { cacheReadTokens: 2, reasoningTokens: 3 },
        },
      },
    ]);
    expect(mocks.create.mock.calls[0][0]).toMatchObject({
      model: "test-model",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
    });
  });

  it("streams compatible reasoning_text deltas used by DeepSeek", async () => {
    mocks.create.mockImplementation(() =>
      events(
        {
          type: "response.reasoning_text.delta",
          item_id: "rs_1",
          output_index: 0,
          content_index: 0,
          delta: "deep ",
          sequence_number: 1,
        },
        {
          type: "response.reasoning_text.delta",
          item_id: "rs_1",
          output_index: 0,
          content_index: 0,
          delta: "thought",
          sequence_number: 2,
        },
        {
          type: "response.reasoning_text.done",
          item_id: "rs_1",
          output_index: 0,
          content_index: 0,
          text: "deep thought",
          sequence_number: 3,
        },
        { type: "response.completed", response: response(), sequence_number: 4 },
      ),
    );

    const adapter = createOpenAIAdapter({ api: "responses", modelId: "test-model" });
    const result = await drain(adapter, [{ role: "user", content: "hi" }]);

    expect(result.filter((event) => event.type === "reasoning")).toEqual([
      { type: "reasoning", content: "deep " },
      { type: "reasoning", content: "thought" },
    ]);
  });

  it("streams parallel function calls using Responses call_id and marks the turn as tool_calls", async () => {
    const output = [
      {
        id: "fc_1",
        type: "function_call",
        status: "completed",
        call_id: "call_1",
        name: "first",
        arguments: '{"x":1}',
      },
      {
        id: "fc_2",
        type: "function_call",
        status: "completed",
        call_id: "call_2",
        name: "second",
        arguments: '{"y":2}',
      },
    ];
    mocks.create.mockImplementation(() =>
      events(
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...output[0], status: "in_progress", arguments: "" },
          sequence_number: 1,
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_1",
          output_index: 0,
          delta: '{"x":1}',
          sequence_number: 2,
        },
        {
          type: "response.output_item.added",
          output_index: 1,
          item: { ...output[1], status: "in_progress", arguments: "" },
          sequence_number: 3,
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "fc_2",
          output_index: 1,
          delta: '{"y":2}',
          sequence_number: 4,
        },
        { type: "response.completed", response: response({ output }), sequence_number: 5 },
      ),
    );

    const result = await drain(createOpenAIAdapter({ api: "responses", modelId: "test-model" }), [
      { role: "user", content: "call tools" },
    ]);

    expect(result.filter((event) => event.type === "tool_call")).toEqual([
      { type: "tool_call", toolCall: { index: 0, id: "call_1", name: "first", arguments: "" } },
      {
        type: "tool_call",
        toolCall: { index: 0, id: "call_1", name: "first", arguments: '{"x":1}' },
      },
      { type: "tool_call", toolCall: { index: 1, id: "call_2", name: "second", arguments: "" } },
      {
        type: "tool_call",
        toolCall: { index: 1, id: "call_2", name: "second", arguments: '{"y":2}' },
      },
    ]);
    expect(result.at(-1)).toMatchObject({ type: "finish", finishReason: "tool_calls" });
  });

  it("preserves compatible include values while enforcing encrypted reasoning state", async () => {
    mocks.create.mockImplementation(() =>
      events({ type: "response.completed", response: response(), sequence_number: 1 }),
    );
    await drain(
      createOpenAIAdapter({
        api: "responses",
        modelId: "test-model",
        responseParams: {
          include: ["message.output_text.logprobs", "reasoning.encrypted_content"],
        },
      }),
      [{ role: "user", content: "hi" }],
    );

    expect(mocks.create.mock.calls[0][0].include).toEqual([
      "message.output_text.logprobs",
      "reasoning.encrypted_content",
    ]);
  });

  it("replays ordered output items and maps tool results to function_call_output", () => {
    const outputItems: JsonObject[] = [
      { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "opaque" },
      {
        id: "fc_1",
        type: "function_call",
        call_id: "call_1",
        name: "lookup",
        arguments: '{"id":1}',
      },
    ];
    const assistant: Message = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", name: "lookup", arguments: '{"id":1}' }],
      provider_state: [
        {
          kind: "@rejelly/adapter-openai/responses",
          version: 1,
          payload: {
            protocol: "responses",
            endpoint: "https://mock.test/v1/",
            responseId: "resp_1",
            outputItems,
          },
        },
      ],
    };

    expect(
      toOpenAIResponseInput([assistant, { role: "tool", tool_call_id: "call_1", content: "ok" }], {
        endpoint: "https://mock.test/v1",
      }),
    ).toEqual({
      input: [...outputItems, { type: "function_call_output", call_id: "call_1", output: "ok" }],
    });
  });

  it("keeps system instructions together at the front of the input across turns", () => {
    const identity = { endpoint: "https://mock.test/v1" };
    expect(
      toOpenAIResponseInput(
        [
          { role: "system", content: "first" },
          { role: "user", content: "question" },
          { role: "system", content: "second" },
          { role: "assistant", content: "answer" },
        ],
        identity,
      ),
    ).toEqual({
      input: [
        { role: "developer", content: "first\n\nsecond" },
        { role: "user", content: [{ type: "input_text", text: "question" }] },
        { role: "assistant", content: "answer" },
      ],
    });
    expect(toOpenAIResponseInput([{ role: "system", content: "" }], identity)).toEqual({
      input: [],
    });
  });

  it("maps schema, function tools, tool choice, images, and system instructions", async () => {
    mocks.create.mockImplementation(() =>
      events({ type: "response.completed", response: response(), sequence_number: 1 }),
    );
    const adapter = createOpenAIAdapter({
      api: "responses",
      modelId: "test-model",
      schemaMode: "json_schema",
    });
    const schema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
      additionalProperties: false,
    };
    for await (const _ of adapter.stream(
      [
        { role: "system", content: "be precise" },
        {
          role: "user",
          content: [
            { type: "text", text: "inspect" },
            { type: "image", image: { url: "data:image/png;base64,AAAA", detail: "low" } },
          ],
        },
      ],
      {
        schema,
        tools: [
          {
            name: "lookup",
            description: "Lookup",
            parameters: z.object({ id: z.number() }),
            handler: vi.fn(),
          },
          {
            name: "manage_download",
            description: "Manage a download",
            parameters: z.discriminatedUnion("action", [
              z.object({ action: z.literal("start"), path: z.string() }).strict(),
              z.object({ action: z.literal("cancel") }).strict(),
            ]),
            handler: vi.fn(),
          },
        ],
        toolChoice: { type: "function", function: { name: "lookup" } },
      },
    )) {
      // drain
    }

    expect(mocks.create.mock.calls[0][0]).not.toHaveProperty("instructions");
    expect(mocks.create.mock.calls[0][0]).toMatchObject({
      text: { format: { type: "json_schema", name: "response", schema, strict: true } },
      tools: [
        { type: "function", name: "lookup", description: "Lookup", strict: false },
        { type: "function", name: "manage_download", strict: false },
      ],
      tool_choice: { type: "function", name: "lookup" },
      input: [
        { role: "developer", content: "be precise" },
        {
          role: "user",
          content: [
            { type: "input_text", text: "inspect" },
            { type: "input_image", detail: "low", image_url: "data:image/png;base64,AAAA" },
          ],
        },
      ],
    });
    expect(mocks.create.mock.calls[0][0].tools[0]).toHaveProperty("strict", false);
    expect(mocks.create.mock.calls[0][0].tools[1].parameters).toMatchObject({
      type: "object",
      anyOf: [
        { type: "object", required: ["action", "path"], additionalProperties: false },
        { type: "object", required: ["action"], additionalProperties: false },
      ],
    });
  });

  it.each<[ResponseParams, string]>([
    [{ store: true }, "store: false"],
    [{ previous_response_id: "resp_old" }, "previous_response_id"],
    [{ include: [] }, "reasoning.encrypted_content"],
  ])("rejects incompatible stateless params %#", async (responseParams, message) => {
    const adapter = createOpenAIAdapter({
      api: "responses",
      modelId: "test-model",
      responseParams,
    });
    await expect(drain(adapter, [{ role: "user", content: "hi" }])).rejects.toThrow(message);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("normalizes a clean iterator close after cancellation to AbortError", async () => {
    const controller = new AbortController();
    mocks.create.mockImplementation(() => {
      controller.abort("Stopped by user");
      return events();
    });
    const adapter = createOpenAIAdapter({ api: "responses", modelId: "test-model" });

    const result = (async () => {
      for await (const _event of adapter.stream([{ role: "user", content: "hi" }], {
        signal: controller.signal,
      })) {
        // Drain the stream.
      }
    })();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("normalizes endpoint-specific stream errors after cancellation to AbortError", async () => {
    const controller = new AbortController();
    mocks.create.mockImplementation(() => {
      controller.abort("Stopped by user");
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        async next() {
          throw new Error("socket closed");
        },
      };
    });
    const adapter = createOpenAIAdapter({ api: "responses", modelId: "test-model" });

    const result = (async () => {
      for await (const _event of adapter.stream([{ role: "user", content: "hi" }], {
        signal: controller.signal,
      })) {
        // Drain the stream.
      }
    })();

    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it.each([
    ["response.failed", "context_length_exceeded", "context_length"],
    ["response.failed", "server_error", "server_error"],
    ["error", "rate_limit_exceeded", "rate_limit"],
    ["error", "invalid_api_key", "auth_error"],
    ["error", "request_timeout", "timeout"],
    ["error", "invalid_prompt", "unknown"],
  ])("preserves and classifies %s (%s) without falling back to Chat", async (type, code, expected) => {
    const failure =
      type === "response.failed"
        ? {
            type,
            response: response({
              status: "failed",
              error: { code, message: "Upstream rejected the request" },
              _request_id: "req-failed-response",
            }),
            sequence_number: 1,
          }
        : {
            type,
            code,
            message: "Upstream rejected the request",
            param: "input",
            request_id: "req-stream-error",
            sequence_number: 1,
          };
    mocks.create.mockImplementation(() => events(failure));
    if (code === "server_error") mocks.requestId = "req-http-header";
    const adapter = createOpenAIAdapter({ api: "responses", modelId: "test-model" });
    const error = await drain(adapter, [{ role: "user", content: "hi" }]).catch((error) => error);
    expect(error).toMatchObject({
      name: "ModelCallError",
      code: expected,
      message: expect.stringContaining("Upstream rejected the request"),
      cause: {
        name: "OpenAIResponsesError",
        code,
        status: 200,
        request_id:
          mocks.requestId ??
          (type === "response.failed" ? "req-failed-response" : "req-stream-error"),
      },
    });
    expect(error.cause.cause).toBe(failure);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});
