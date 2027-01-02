import type { Message } from "@rejelly/core";
import { isInstructionMessage } from "@rejelly/core/policy";
import { isCompactionBridgeMessage } from "../../../shared/conversation/compactionMessages";
import type { ContextUpdate } from "../../../shared/host/presentationBindings";
import { estimateMessagesTokens, estimateTokens } from "../../../shared/model/budget/tokenEstimate";
import { messageContentToText } from "../../../shared/model/message/content";
import { projectToolSchemas } from "../../../shared/model/observation/modelInputMetrics";

function category(message: Message): string {
  if (message.role === "system") return "System";
  if (message.role === "assistant") return "Assistant";
  if (message.role === "tool") return "Tool results";
  if (isCompactionBridgeMessage(message)) return "Summary";
  if (!isInstructionMessage(message)) return "User";
  const text = messageContentToText(message.content);
  if (text.includes("<persistent-memory")) return "Memory";
  if (text.includes("<available_skills")) return "Skills";
  if (text.includes("<available_mcp_servers")) return "MCP catalog";
  return "Instructions";
}

function add(map: Map<string, number>, name: string, value: number) {
  if (value > 0) map.set(name, (map.get(name) ?? 0) + value);
}

function sum(groups: Map<string, number>) {
  return [...groups.values()].reduce((total, n) => total + n, 0);
}

// Round cumulative boundaries rather than independent shares so every subtotal balances.
function fit(groups: Map<string, number>, target: number) {
  const total = sum(groups);
  if (total === target) return groups;
  let cumulative = 0;
  let allocated = 0;
  const adjusted = new Map<string, number>();
  for (const [name, tokens] of groups) {
    cumulative += tokens;
    const boundary = Math.round((cumulative * target) / total);
    adjusted.set(name, boundary - allocated);
    allocated = boundary;
  }
  return adjusted;
}

/** Retain only counts, never model messages, tool implementations or image payloads. */
export function measureContext(update: ContextUpdate, previousSchemas?: Map<string, number>) {
  const { messages, tools, anchor } = update;
  // Restored history cannot tell us which schemas the provider saw. An explicit [] can.
  let schemas = previousSchemas;
  if (tools) {
    schemas = new Map<string, number>();
    for (const schema of projectToolSchemas({ tools: [...tools] })) {
      add(schemas, schema.name, estimateTokens(JSON.stringify(schema)));
    }
  }
  const base = new Map<string, number>();
  const task = new Map<string, number>();
  const results = new Map<string, number>();
  const calls = new Map<string, string>();
  let messageTokens = 0;
  for (const message of messages) {
    let tokens = estimateMessagesTokens([message]);
    messageTokens += tokens;
    const groups = message.role === "system" || isInstructionMessage(message) ? base : task;
    for (const call of message.tool_calls ?? []) {
      calls.set(call.id, call.name);
      const size = estimateTokens(JSON.stringify(call));
      add(task, "Tool calls", size);
      tokens -= size;
    }
    if (message.role === "system") {
      const text = messageContentToText(message.content);
      const start = text.indexOf("<workspace-instructions");
      if (start >= 0) {
        const project = Math.min(tokens, estimateTokens(text.slice(start)));
        add(groups, "Project rules", project);
        tokens -= project;
      }
    }
    if (Array.isArray(message.content) && message.content.some((part) => part.type === "image")) {
      const image = Math.max(
        0,
        tokens -
          estimateMessagesTokens([
            { ...message, content: message.content.filter((part) => part.type !== "image") },
          ]),
      );
      add(groups, "Images", image);
      tokens -= image;
    }
    if (message.role === "tool")
      add(results, calls.get(message.tool_call_id ?? "") ?? "Other", tokens);
    add(groups, category(message), tokens);
  }
  const schemaTokens = schemas ? sum(schemas) : 0;
  add(base, "Tool definitions", schemaTokens);
  const estimated = messageTokens + schemaTokens;
  // A provider anchor already includes tools and framing. Don't add the preview prefix twice.
  const used = anchor
    ? anchor.promptTokens + Math.max(0, messageTokens - estimateMessagesTokens(anchor.messages))
    : estimated;
  const attributed = Math.min(used, estimated);
  const baseTokens = estimated ? Math.round((sum(base) * attributed) / estimated) : 0;
  const taskTokens = attributed - baseTokens;
  const baseGroups = fit(base, baseTokens);
  const taskGroups = fit(task, taskTokens);
  return {
    used,
    estimated,
    messageTokens,
    baseTokens,
    taskTokens,
    unattributed: used - attributed,
    base: baseGroups,
    task: taskGroups,
    results: fit(results, taskGroups.get("Tool results") ?? 0),
    // Preserve raw schema estimates for the next update, not the scaled display values.
    schemas,
    definitions: schemas && fit(schemas, baseGroups.get("Tool definitions") ?? 0),
    anchored: !!anchor,
  };
}
