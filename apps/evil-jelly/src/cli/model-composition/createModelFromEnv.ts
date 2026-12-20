/** CLI model composition from the already-loaded process environment. */

import {
  type ChatCompletionParams,
  createOpenAIAdapter,
  type ResponseParams,
} from "@rejelly/adapter-openai";
import { augmentModel, isContextNotFoundError, type ModelAdapter } from "@rejelly/core";
import { env } from "../../shared/configuration/env";
import { getBinding } from "../../shared/host/context";
import { registerSessionModelConfiguration } from "../../shared/model/observation/modelConfiguration";
import { withModelInputMetrics } from "../../shared/model/observation/modelInputMetrics";
import { createZstdFetch } from "./requestCompression";
import { type ConnectionRetryMode, type ModelRetryNotice, withRetry } from "./withRetry";

export interface CreateOpenAIModelOptions {
  connectionRetry?: ConnectionRetryMode;
}

function reportModelRetry(notice: ModelRetryNotice): void {
  try {
    const binding = getBinding();
    const now = Date.now();
    binding.onReconnectUpdate?.({
      stage: notice.type === "retry_wait" ? "backoff" : "attempt",
      kind: notice.kind,
      attempt: notice.attempt,
      ...(notice.maxAttempts === undefined ? {} : { maxAttempts: notice.maxAttempts }),
      errorCode: notice.errorCode,
      stageStartedAt: now,
      ...(notice.type === "retry_wait" ? { retryAt: now + notice.delayMs } : {}),
    });
  } catch (error) {
    if (!isContextNotFoundError(error)) throw error;
  }
}

function isDeepSeekModelConfig(options: {
  modelId: string;
  provider: string;
  baseURL: string;
}): boolean {
  const modelId = options.modelId.trim().toLowerCase();
  const provider = options.provider.trim().toLowerCase();
  const baseURL = options.baseURL.trim().toLowerCase();
  return provider === "deepseek" || modelId.includes("deepseek") || baseURL.includes("deepseek");
}

function resolveChatReasoningParams(
  effort: string,
  isDeepSeek: boolean,
): ChatCompletionParams | undefined {
  if (!effort) return undefined;
  const params: Record<string, unknown> = { reasoning_effort: effort };
  if (isDeepSeek) {
    params.thinking = { type: effort === "none" ? "disabled" : "enabled" };
  }
  return params as ChatCompletionParams;
}

function resolveResponseParams(effort: string): ResponseParams | undefined {
  return effort ? ({ reasoning: { effort } } as ResponseParams) : undefined;
}

export function createOpenAIModelFromEnv(options: CreateOpenAIModelOptions = {}): ModelAdapter {
  const apiKey = env.OPENAI_API_KEY;
  const modelId = env.OPENAI_MODEL_ID;
  const baseURL = env.OPENAI_BASE_URL;
  const provider = env.OPENAI_PROVIDER;
  const protocol = env.OPENAI_API_PROTOCOL;
  const effort = env.OPENAI_REASONING_EFFORT.trim().toLowerCase();
  const isDeepSeek = isDeepSeekModelConfig({ modelId, provider, baseURL });
  const sharedConfig = {
    modelId,
    baseURL,
    provider,
    apiKey,
    ...(env.OPENAI_REQUEST_COMPRESSION !== "off"
      ? { fetch: createZstdFetch(globalThis.fetch, env.OPENAI_REQUEST_COMPRESSION) }
      : {}),
    // Evil owns model-call retries so one logical attempt cannot multiply with
    // the OpenAI SDK's default retries (and any retries performed by a gateway).
    // A gateway may wait for an upstream SSE event before sending response headers.
    // Give queued reasoning requests time to start, then bound each protocol-event wait
    // independently instead of imposing a total generation deadline.
    requestOption: { maxRetries: 0, timeout: 300_000 },
    streamIdleTimeoutMs: 300_000,
    ...(isDeepSeek ? { schemaMode: "json_object" as const } : {}),
  };

  const responseParams = resolveResponseParams(effort);
  const chatCompletionParams = resolveChatReasoningParams(effort, isDeepSeek);
  const adapter =
    protocol === "responses"
      ? createOpenAIAdapter({
          ...sharedConfig,
          api: "responses",
          ...(responseParams ? { responseParams } : {}),
        })
      : createOpenAIAdapter({
          ...sharedConfig,
          api: "chat_completions",
          ...(chatCompletionParams ? { chatCompletionParams } : {}),
        });

  const model = augmentModel(adapter, [
    withModelInputMetrics(),
    withRetry({
      maxAttempts: env.OPENAI_RETRY_MAX_ATTEMPTS,
      connectionRetry: options.connectionRetry,
      onRetry: reportModelRetry,
    }),
  ]);
  return registerSessionModelConfiguration(model, {
    modelId,
    provider,
    protocol,
    endpoint: baseURL,
    ...(effort ? { reasoningEffort: effort } : {}),
  });
}
