import { Box, Text, useInput, useWindowSize } from "ink";
import { useState } from "react";
import wrapAnsi from "wrap-ansi";
import { env } from "../../../shared/configuration/env";
import type { StatusUsage } from "../../../shared/session/recentUsage";

import { type ContextRow, contextRows } from "./contextTree";
import { formatCosts } from "./format";
import { useSessionStatus } from "./statusStore";

const tabs = ["Overview", "Context", "Usage", "Runtime"];
const num = (n?: number) => n?.toLocaleString("en-US") ?? "—";
const percent = (n: number, total: number) => (total ? `${((100 * n) / total).toFixed(1)}%` : "—");
const hit = (u: StatusUsage) =>
  u.cacheReadTokens === undefined ? "—" : percent(u.cacheReadTokens, u.promptTokens);
const cost = (u: StatusUsage) => (Object.keys(u.costs).length ? formatCosts(u.costs) : "—");
const field = (label: string, value: string | number) => `  ${label.padEnd(19)} ${value}`;

function usageLines(scopes: [string, StatusUsage | undefined][], width: number) {
  const metrics: [string, (u: StatusUsage) => string][] = [
    ["Input", (u) => num(u.promptTokens)],
    ["  Cached", (u) => num(u.cacheReadTokens)],
    [
      "  Uncached",
      (u) =>
        u.cacheReadTokens === undefined
          ? "—"
          : num(Math.max(0, u.promptTokens - u.cacheReadTokens)),
    ],
    ["Output", (u) => num(u.completionTokens)],
    ["  Reasoning", (u) => num(u.reasoningTokens)],
    [
      "  Other output",
      (u) =>
        u.reasoningTokens === undefined
          ? "—"
          : num(Math.max(0, u.completionTokens - u.reasoningTokens)),
    ],
    ["Total", (u) => num(u.totalTokens)],
    ["Cache write", (u) => num(u.cacheWriteTokens)],
    ["Cache hit", hit],
    ["Model calls", (u) => num(u.callCount)],
    ["Cost", cost],
  ];
  if (width < 65)
    return scopes.flatMap(([label, u]) => [
      label,
      ...(u ? metrics.map(([name, read]) => field(name, read(u))) : ["  —"]),
    ]);
  const row = (name: string, values: string[]) =>
    `  ${name.padEnd(16)}${values.map((v) => v.padStart(15)).join("")}`;
  return [
    row(
      "Tokens",
      scopes.map(([name]) => name),
    ),
    ...metrics.map(([name, read]) =>
      row(
        name,
        scopes.map(([, u]) => (u ? read(u) : "—")),
      ),
    ),
  ];
}

export function StatusOverlay({ approvalMode }: { approvalMode: string }) {
  const state = useSessionStatus();
  const { rows, columns } = useWindowSize();
  const [tab, setTab] = useState(0);
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState(() => new Set(["Base context", "Task context"]));
  const [focus, setFocus] = useState<string>();
  const { session, runtime, context, latestCompact } = state;
  const width = Math.max(1, columns - 2);
  // The alternate screen repaints from the origin without a trailing newline.
  const showTitle = rows >= 3;
  const showTabs = rows >= 4;
  const gap = rows >= 6 ? 1 : 0;
  const height = Math.max(1, rows - 1 - Number(showTitle) - Number(showTabs) - gap);
  function page() {
    if (!session || !runtime) return [];
    const { budget, contextWindow, thresholdTokens } = session;
    const used = context?.used;
    const bar =
      used && thresholdTokens > 0
        ? Math.min(24, Math.max(1, Math.round((24 * used) / thresholdTokens)))
        : 0;
    const capacity = [
      `Auto-compact budget   ${used === undefined ? "Not measured" : `~${num(used)}`} / ${num(thresholdTokens)}`,
      ...(used === undefined
        ? []
        : [
            `  ${"█".repeat(bar).padEnd(24, "░")} ${percent(used, thresholdTokens)} used`,
            field(
              used > thresholdTokens ? "Over threshold" : "Until auto-compact",
              `~${num(Math.abs(thresholdTokens - used))}`,
            ),
          ]),
      field(
        "Model window",
        `${num(contextWindow)}${env.OPENAI_CONTEXT_WINDOW ? "" : " (default)"}${used === undefined ? "" : ` · ${percent(used, contextWindow)} used`}`,
      ),
    ];
    const model = [
      field("Model", env.OPENAI_MODEL_ID),
      field(
        "Reasoning effort",
        env.OPENAI_REASONING_EFFORT.trim().toLowerCase() || "Provider default",
      ),
      field("Provider / API", `${env.OPENAI_PROVIDER} / ${env.OPENAI_API_PROTOCOL}`),
    ];
    switch (tab) {
      case 1:
        return [
          ...capacity,
          field("Threshold", `${percent(thresholdTokens, contextWindow)} of window`),
          ...(context
            ? [
                field(
                  "Task budget",
                  context.schemas
                    ? `~${num(Math.max(0, thresholdTokens - context.baseTokens))} (threshold − base)`
                    : "—",
                ),
                "Composition · estimated shares of total context",
                `  ${context.anchored ? "Provider input + estimated additions" : "Local estimate"}`,
                ...(!context.schemas ? ["  Prefix unavailable · history only"] : []),
                ...(context.estimated > context.used
                  ? [`  Scaled from ${num(context.estimated)} local tokens to match total.`]
                  : []),
                ...contextRows(context, open),
              ]
            : []),
          field("Compactions (run)", state.compactions),
          ...(latestCompact
            ? [
                field(
                  "Last (messages)",
                  `~${num(latestCompact.before)} → ~${num(latestCompact.after)}`,
                ),
              ]
            : []),
        ];
      case 2:
        return [
          ...usageLines(
            [
              ["Last call", state.last],
              ["Latest turn", state.turn],
              ["Session", budget],
            ],
            width,
          ),
          "",
          "  Includes resumed usage. — means no recorded data.",
          "  Cached and reasoning are included in input and output respectively.",
        ];
      case 3:
        return [
          "Configuration",
          field("Environment", runtime.profile),
          ...model,
          field("Compression", env.OPENAI_REQUEST_COMPRESSION),
          field("Max attempts", env.OPENAI_RETRY_MAX_ATTEMPTS),
          field("Review", runtime.review ? "Enabled" : "Disabled"),
          field("Approval mode", approvalMode),
          "Capabilities",
          field(
            "Built-in tools",
            context?.schemas
              ? context.schemas.size - Number(context.schemas.has("readArtifact"))
              : "—",
          ),
          field(
            "MCP servers",
            session.mcp
              ? `${session.mcp.configured} configured · ${session.mcp.ready} ready · ${session.mcp.routable} routable`
              : "—",
          ),
          field("MCP selected", session.servers.join(", ") || "None"),
          field("MCP tool grants", session.grants),
          field("Available skills", session.skills),
          field("Memories", session.memories),
          "Application",
          field("Evil Jelly", runtime.version),
          field("Platform", `${process.platform} ${process.arch}`),
          field("Workspace", session.workspace),
        ];
      default:
        return [
          "Model",
          ...model,
          ...capacity,
          "Session usage",
          field("Input / output", `${num(budget.promptTokens)} / ${num(budget.completionTokens)}`),
          field("Cache hit", hit(budget)),
          field("Reasoning tokens", num(budget.reasoningTokens)),
          field("Calls / cost", `${num(budget.callCount)} / ${cost(budget)}`),
          "Session",
          field("Workspace", session.workspace),
          field("Active turns", session.turns),
          field("ID", session.sessionId),
        ];
    }
  }
  const nodes: { row: ContextRow; line: number }[] = [];
  const lines: { text: string; heading: boolean; id?: string }[] = [];
  for (const item of page()) {
    const row = typeof item === "string" ? undefined : item;
    const text = typeof item === "string" ? item : item.text;
    if (row) nodes.push({ row, line: lines.length });
    for (const part of wrapAnsi(text, row ? Math.max(1, width - 2) : width, {
      hard: true,
      trim: false,
    }).split("\n")) {
      lines.push({ text: part, heading: !row && !text.startsWith(" "), id: row?.id });
    }
  }
  const max = Math.max(0, lines.length - height);
  const index = Math.max(
    0,
    nodes.findIndex((node) => node.row.id === focus),
  );
  const selected = nodes[index];
  const current = selected?.row;
  // Preserve the budget header on entry, even if the first node is below the fold.
  let start = Math.min(offset, max);
  if (focus && selected)
    start = Math.max(selected.line - height + 1, Math.min(start, selected.line));
  function select(i: number) {
    const target = nodes[i];
    if (!target) return;
    setFocus(target.row.id);
    setOffset(start);
  }
  useInput((input, key) => {
    if (key.escape || input === "q") {
      useSessionStatus.setState({ open: false });
      return;
    }
    if (key.tab || /^[1-4]$/.test(input)) {
      setTab(
        key.tab ? (tab + (key.shift ? -1 : 1) + tabs.length) % tabs.length : Number(input) - 1,
      );
      setOffset(0);
      setFocus(undefined);
      return;
    }
    if (current && (key.leftArrow || key.rightArrow || key.return || input === " ")) {
      if (key.leftArrow && !current.expanded) {
        select(nodes.findIndex((node) => node.row.id === current.parent));
      } else if (key.rightArrow && current.expanded) {
        select(index + 1);
      } else if (current.expanded !== undefined) {
        const next = new Set(open);
        if (current.expanded) next.delete(current.id);
        else next.add(current.id);
        setOpen(next);
        select(index);
      }
      return;
    }
    if (current && (key.upArrow || key.downArrow)) {
      const next = index + (key.upArrow ? -1 : 1);
      if (nodes[next] && selected.line < start + height && selected.line >= start) {
        select(next);
        return;
      }
    }
    if (key.home || key.end || key.pageUp || key.pageDown || key.upArrow || key.downArrow) {
      const step = key.pageDown || key.pageUp ? height : 1;
      const top = key.home
        ? 0
        : key.end
          ? max
          : Math.max(0, Math.min(max, start + (key.upArrow || key.pageUp ? -step : step)));
      const visible = nodes.filter((node) => node.line >= top && node.line < top + height);
      setOffset(top);
      setFocus((key.end || key.downArrow || key.pageDown ? visible.at(-1) : visible[0])?.row.id);
    }
  });
  return (
    <Box flexDirection="column" width={columns} paddingX={1} height={rows} overflow="hidden">
      {showTitle ? (
        <Text bold color="cyan" wrap="truncate-end">
          Session status · {tabs[tab]}
        </Text>
      ) : null}
      {showTabs ? (
        <Text wrap="truncate-end">
          {tabs.map((label, i) => (
            <Text key={label} inverse={i === tab}>{` ${i + 1} ${label} `}</Text>
          ))}
        </Text>
      ) : null}
      <Box flexDirection="column" height={height} marginTop={gap} overflow="hidden">
        {lines.slice(start, start + height).map(({ text, heading, id }, i) => (
          <Text
            key={`${start + i}:${text}`}
            wrap="truncate-end"
            bold={heading}
            color={heading || (id && id === current?.id) ? "cyan" : undefined}
          >
            {id ? (id === current?.id && start + i === selected.line ? "❯ " : "  ") : ""}
            {text || " "}
          </Text>
        ))}
      </Box>
      {rows >= 2 ? (
        <Text dimColor wrap="truncate-end">
          Esc Close · Tab Switch ·{" "}
          {current ? "↑↓ Move · ←→ Tree · Enter/Space Toggle" : "↑↓ Scroll"}
          {max ? ` · ${start + 1}–${Math.min(lines.length, start + height)}/${lines.length}` : ""}
        </Text>
      ) : null}
    </Box>
  );
}
