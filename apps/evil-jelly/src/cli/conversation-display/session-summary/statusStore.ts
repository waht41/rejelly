import { create } from "zustand";
import type {
  ConversationPresentationBindings,
  SessionStatusPresentation,
} from "../../../shared/host/presentationBindings";
import { addCall, type StatusUsage } from "../../../shared/session/recentUsage";
import { measureContext } from "./context";

interface RuntimeInfo {
  version: string;
  profile: string;
  review: boolean;
}

interface State {
  open: boolean;
  runtime?: RuntimeInfo;
  session?: SessionStatusPresentation;
  context?: ReturnType<typeof measureContext>;
  last?: StatusUsage;
  turn?: StatusUsage;
  compactions: number;
  latestCompact?: { before: number; after: number };
}

const initial: State = { open: false, compactions: 0 };
export const useSessionStatus = create<State>(() => initial);

export function createStatusBindings(
  runtime: RuntimeInfo,
): NonNullable<ConversationPresentationBindings["status"]> {
  let activeTrace: string | undefined;
  let initialized = false;
  let turnActive = false;
  const reported = new Set<"reasoningTokens" | "cacheReadTokens" | "cacheWriteTokens">();
  // Durable budgets historically default unreported dimensions to zero.
  function available(budget: StatusUsage): StatusUsage {
    const result = { ...budget };
    for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
      if (!budget[key] && !reported.has(key)) delete result[key];
    }
    return result;
  }
  const set = useSessionStatus.setState;
  return {
    reset(traceId, recent) {
      if (initialized && activeTrace === traceId) return false;
      initialized = true;
      activeTrace = traceId;
      turnActive = false;
      reported.clear();
      for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
        if (recent?.last?.[key] !== undefined || recent?.turn?.[key] !== undefined)
          reported.add(key);
      }
      set({ ...initial, runtime, ...recent }, true);
      return true;
    },
    update(session, open) {
      set((state) => ({
        session: { ...session, budget: available(session.budget) },
        open: open || state.open,
      }));
    },
    setTurnActive(active) {
      turnActive = active;
      if (active) set({ turn: undefined });
    },
    context(update) {
      set((state) => {
        const context = measureContext(update, state.context?.schemas);
        return update.compactedFrom === undefined
          ? { context }
          : {
              context,
              compactions: state.compactions + 1,
              latestCompact: {
                before: update.compactedFrom,
                after: context.messageTokens,
              },
            };
      });
    },
    usage(delta, budget) {
      set(({ session, turn }) => {
        if (!session) return {};
        for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
          if (delta.details?.[key] !== undefined) reported.add(key);
        }
        const next = { session: { ...session, budget: available(budget) } };
        if (!delta.items.some((item) => item.type === "model")) return next;
        const last: StatusUsage = {
          promptTokens: delta.promptTokens,
          completionTokens: delta.completionTokens,
          totalTokens: delta.totalTokens,
          callCount: delta.callCount,
          costs: delta.costs,
          reasoningTokens: delta.details?.reasoningTokens,
          cacheReadTokens: delta.details?.cacheReadTokens,
          cacheWriteTokens: delta.details?.cacheWriteTokens,
        };
        if (!turnActive) return { ...next, last };
        return { ...next, last, turn: addCall(turn, last) };
      });
    },
  };
}
