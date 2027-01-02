export interface StatusUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  callCount: number;
  costs: Record<string, number>;
}

export interface RecentUsage {
  last?: StatusUsage;
  turn?: StatusUsage;
}

function sumOptional(a?: number, b?: number) {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/** Keep live and replayed turns on the same accounting rules. */
export function addCall(turn: StatusUsage | undefined, call: StatusUsage): StatusUsage {
  if (!turn) return call;
  const costs = { ...turn.costs };
  for (const [unit, amount] of Object.entries(call.costs))
    costs[unit] = (costs[unit] ?? 0) + amount;
  return {
    promptTokens: turn.promptTokens + call.promptTokens,
    completionTokens: turn.completionTokens + call.completionTokens,
    totalTokens: turn.totalTokens + call.totalTokens,
    callCount: turn.callCount + call.callCount,
    costs,
    reasoningTokens: sumOptional(turn.reasoningTokens, call.reasoningTokens),
    cacheReadTokens: sumOptional(turn.cacheReadTokens, call.cacheReadTokens),
    cacheWriteTokens: sumOptional(turn.cacheWriteTokens, call.cacheWriteTokens),
  };
}
