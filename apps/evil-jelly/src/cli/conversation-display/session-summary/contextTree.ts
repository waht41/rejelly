import type { measureContext } from "./context";

export interface ContextRow {
  id: string;
  parent?: string;
  expanded?: boolean;
  text: string;
}

/** Stable paths keep focus on the same item when live token counts change the sort order. */
export function contextRows(context: ReturnType<typeof measureContext>, open: ReadonlySet<string>) {
  const rows: ContextRow[] = [];
  function append(
    name: string,
    tokens: number | undefined,
    parent?: string,
    children?: Map<string, number>,
  ) {
    const id = parent ? `${parent}/${name}` : name;
    const expanded = children?.size ? open.has(id) : undefined;
    const marker = expanded === undefined ? " " : expanded ? "▾" : "▸";
    const indent = parent ? (parent.includes("/") ? "      " : "   ") : "";
    const label = `${indent}${marker} ${name}`;
    const count = tokens?.toLocaleString("en-US") ?? "—";
    const share =
      tokens !== undefined && context.used ? `${((100 * tokens) / context.used).toFixed(1)}%` : "—";
    rows.push({
      id,
      parent,
      expanded,
      text: `${label.padEnd(24)} ${count.padStart(10)}  ${share.padStart(6)}`,
    });
    if (!expanded || !children) return;
    for (const [child, value] of [...children].sort((a, b) => b[1] - a[1])) {
      const details =
        child === "Tool definitions"
          ? context.definitions
          : child === "Tool results"
            ? context.results
            : undefined;
      append(
        child,
        !parent && child === "Tool definitions" && !context.schemas ? undefined : value,
        id,
        parent ? undefined : details,
      );
    }
  }
  const base = new Map(context.base);
  if (!context.schemas?.size) base.set("Tool definitions", 0);
  append("Base context", context.schemas ? context.baseTokens : undefined, undefined, base);
  append("Task context", context.taskTokens, undefined, context.task);
  append("Unattributed", context.unattributed);
  return rows;
}
