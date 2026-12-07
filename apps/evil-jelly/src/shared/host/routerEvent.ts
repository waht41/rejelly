import type { PromptInput } from "../model/prompt/promptInput";

/**
 * Host-emitted wakeup event when a session-scoped schedule fires.
 * Kept in shared/host so submission-dispatch, cli bindings, unified-conversation,
 * and domains/schedule can exchange wakeup events without cross-layer cycles.
 */
export interface ScheduledWakeupEvent {
  readonly kind: "scheduled_wakeup";
  readonly scheduleId: string;
  readonly label: string;
  readonly triggerKind: "after" | "cron";
  readonly prompt: string;
  readonly runNumber: number;
  readonly maxRuns: number;
  readonly final: boolean;
  readonly firedAtIso: string;
  readonly firedAtMs?: number;
  readonly nextRunAtIso?: string;
  /** Number of fires merged into this queued wakeup while the agent was busy (>1 only when coalesced). */
  readonly coalescedCount?: number;
}

export type MainRouterEvent =
  | { readonly kind: "user_input"; readonly input: PromptInput }
  | ScheduledWakeupEvent;
