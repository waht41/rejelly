/** Pure projection of tool inputs and results into bounded observation text. */

import type { ToolContext } from "@rejelly/core";

function formatPathList(paths: string[], maxShow = 4): string {
  if (paths.length === 0) {
    return "(none)";
  }
  if (paths.length <= maxShow) {
    return paths.join(", ");
  }
  return `${paths.slice(0, maxShow - 1).join(", ")} … (+${paths.length - (maxShow - 1)} more)`;
}

function formatToolProgressLine(ctx: ToolContext): string {
  const input = ctx.input as Record<string, unknown>;

  if (ctx.toolName === "list_directory") {
    const dirPath = typeof input.dirPath === "string" ? input.dirPath : ".";
    const depth = typeof input.depth === "number" ? input.depth : 1;
    return `[Tools] list_directory → ${dirPath} (depth ${depth})…\n`;
  }
  if (ctx.toolName === "memory_read") {
    const scope = typeof input.scope === "string" ? input.scope : "all";
    const view = typeof input.view === "string" ? input.view : "catalog";
    const ids = Array.isArray(input.ids) ? input.ids : [];
    const idsHint = view === "detail" ? ` (${ids.length} ids)` : "";
    return `[Tools] memory_read → ${scope}/${view}${idsHint}…\n`;
  }
  if (ctx.toolName === "memory_edit") {
    const change =
      typeof input.change === "object" && input.change !== null
        ? (input.change as Record<string, unknown>)
        : {};
    const kind = typeof change.kind === "string" ? change.kind : "change";
    if (kind === "add") {
      const scope = typeof change.scope === "string" ? change.scope : "project";
      return `[Tools] memory_edit → add/${scope}…\n`;
    }
    const id = typeof change.id === "string" ? change.id : "(memory)";
    return `[Tools] memory_edit → ${kind}/${id}…\n`;
  }
  if (ctx.toolName === "read_file") {
    const rawEntries = Array.isArray(input.filePaths) ? (input.filePaths as unknown[]) : [];
    const filePaths = rawEntries.map((entry) => {
      if (typeof entry === "string") {
        return entry;
      }
      const { path, offset, limit } = (entry ?? {}) as {
        path?: unknown;
        offset?: unknown;
        limit?: unknown;
      };
      const base = typeof path === "string" ? path : "(path)";
      const range =
        offset !== undefined || limit !== undefined ? `@${offset ?? 1}+${limit ?? "∞"}` : "";
      return `${base}${range}`;
    });
    const reason = typeof input.reason === "string" ? input.reason.trim() : "";
    const reasonHint = reason.length > 0 ? ` | reason: ${reason.slice(0, 80)}` : "";
    return `[Tools] read_file → ${formatPathList(filePaths)}${reasonHint}\n`;
  }
  if (ctx.toolName === "fuzzy_search_paths") {
    const keyword = typeof input.keyword === "string" ? input.keyword : "";
    const directory = typeof input.directory === "string" ? input.directory : ".";
    return `[Tools] fuzzy_search_paths → ${JSON.stringify(keyword)} (in ${directory})…\n`;
  }
  if (ctx.toolName === "web_search") {
    const query = typeof input.query === "string" ? input.query : "";
    return `[Tools] web_search → ${JSON.stringify(query)}…\n`;
  }
  if (ctx.toolName === "grep") {
    const q = String(input.query ?? "");
    const glob = typeof input.filePattern === "string" ? input.filePattern : "";
    return `[Tools] grep → "${q}"${glob ? ` [glob ${glob}]` : ""}…\n`;
  }

  if (ctx.toolName === "edit_file") {
    const targets = Array.isArray(input.targets)
      ? (input.targets as Array<Record<string, unknown>>)
      : [];
    if (targets.length > 0) {
      const filePaths = targets
        .map((item) => (typeof item.filePath === "string" ? item.filePath : ""))
        .filter((p) => p.length > 0);
      const totalEdits = targets.reduce((sum, item) => {
        const edits = Array.isArray(item.edits) ? item.edits.length : 0;
        return sum + edits;
      }, 0);
      const editsHint = totalEdits > 0 ? ` (${totalEdits} edits)` : "";
      return filePaths.length > 0
        ? `[Tools] edit_file → ${formatPathList(filePaths)}${editsHint} (building unified diff for review…)\n`
        : `[Tools] edit_file…\n`;
    }
    return `[Tools] edit_file…\n`;
  }
  if (ctx.toolName === "create_file") {
    const targets = Array.isArray(input.targets)
      ? (input.targets as Array<Record<string, unknown>>)
      : [];
    if (targets.length > 0) {
      const filePaths = targets
        .map((item) => (typeof item.filePath === "string" ? item.filePath : ""))
        .filter((p) => p.length > 0);
      return filePaths.length > 0
        ? `[Tools] create_file → ${formatPathList(filePaths)} (preview for review…)\n`
        : `[Tools] create_file…\n`;
    }
    return `[Tools] create_file…\n`;
  }
  if (ctx.toolName === "delete_file") {
    const targetPaths = Array.isArray(input.targetPaths) ? (input.targetPaths as string[]) : [];
    return targetPaths.length > 0
      ? `[Tools] delete_file → ${formatPathList(targetPaths)} (preview for review…)\n`
      : `[Tools] delete_file…\n`;
  }
  if (ctx.toolName === "view_image") {
    const image = typeof input.image === "string" ? input.image : "";
    return `[Tools] view_image → ${image || "(image)"}…\n`;
  }
  if (ctx.toolName === "run_command") {
    const command = typeof input.command === "string" ? input.command : "";
    const cwd = typeof input.cwd === "string" ? input.cwd : "";
    return `[Tools] run_command → ${command}${cwd ? ` (cwd: ${cwd})` : ""}\n`;
  }
  if (ctx.toolName === "schedule_create") {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    const trigger =
      typeof input.trigger === "object" && input.trigger !== null
        ? (input.trigger as Record<string, unknown>)
        : {};
    const kind = typeof trigger.kind === "string" ? trigger.kind : "schedule";
    const cadence =
      kind === "after" && typeof trigger.delaySeconds === "number"
        ? `in ${trigger.delaySeconds}s`
        : kind === "cron" && typeof trigger.cron === "string"
          ? `cron "${trigger.cron}"`
          : kind;
    return `[Tools] schedule_create → ${cadence}${label ? ` (${label})` : ""}…\n`;
  }
  if (ctx.toolName === "schedule_manage") {
    const action = typeof input.action === "string" ? input.action : "manage";
    const id = typeof input.scheduleId === "string" ? ` ${input.scheduleId}` : "";
    return `[Tools] schedule_manage → ${action}${id}…\n`;
  }
  if (ctx.toolName === "mcp_reference") {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    return `[Tools] mcp_reference → "${query || "(empty query)"}"…\n`;
  }
  if (ctx.toolName === "mcp_request") {
    const serverId = typeof input.serverId === "string" ? input.serverId : "(MCP server)";
    return `[Tools] mcp_request → ${serverId}…\n`;
  }
  if (ctx.toolName === "mcp_call") {
    const tool =
      typeof input.tool === "object" && input.tool !== null
        ? (input.tool as Record<string, unknown>)
        : {};
    const serverId = typeof tool.serverId === "string" ? tool.serverId : "";
    const nativeToolName = typeof tool.nativeToolName === "string" ? tool.nativeToolName : "";
    const identity =
      serverId && nativeToolName ? `${serverId}/${nativeToolName}` : serverId || "(MCP tool)";
    return `[Tools] mcp_call → ${identity}…\n`;
  }

  return `[Tools] ${ctx.toolName}…\n`;
}

/**
 * A summary is a headline, rendered as a single truncated row. A command that
 * carries its own newlines (a heredoc, a pasted script) would otherwise still
 * span several rows, since truncation applies per line. The exact text stays
 * recoverable — `/expand-tool #N` prints the tool's arguments verbatim.
 */
function toHeadline(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}

export function stringifyToolResult(r: unknown): string {
  if (typeof r === "string") return r;
  try {
    return JSON.stringify(r, null, 2);
  } catch {
    return String(r);
  }
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split("\n").length;
}

function summarizeText(value: string): string {
  return `<omitted: ${value.length} chars, ${lineCount(value)} lines>`;
}

const WRITE_TEXT_KEYS = new Set([
  "content",
  "proposedContent",
  "replaceBlock",
  "searchBlock",
  "unifiedDiff",
]);

function summarizeWriteValue(value: unknown, key?: string): unknown {
  if (typeof value === "string" && key !== undefined && WRITE_TEXT_KEYS.has(key)) {
    return summarizeText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => summarizeWriteValue(item, key));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }

  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = summarizeWriteValue(child, key);
  }
  return out;
}

function isWriteTool(toolName: string): boolean {
  return ["write", "edit", "multiedit", "edit_file", "create_file", "delete_file"].includes(
    toolName.toLowerCase(),
  );
}

function stringifyToolArgs(toolName: string, input: unknown): string {
  const value = isWriteTool(toolName) ? summarizeWriteValue(input) : input;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function previewToolResult(text: string, maxLines = 6, maxChars = 600): string {
  const lines = text.split("\n").slice(0, maxLines).join("\n").slice(0, maxChars);
  return lines.length < text.length ? `${lines}\n…` : lines;
}

export function projectToolStart(ctx: ToolContext): { summary: string; args: string } {
  return {
    summary: toHeadline(formatToolProgressLine(ctx).replace(/…?\n$/, "")),
    args: stringifyToolArgs(ctx.toolName, ctx.input),
  };
}
