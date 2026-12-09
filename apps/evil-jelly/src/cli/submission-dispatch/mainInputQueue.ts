import { releasePromptResources } from "../../shared/host/promptResourceLifecycle";
import type { MainRouterEvent, ScheduledWakeupEvent } from "../../shared/host/routerEvent";
import { copyPromptInput, type PromptInput } from "../../shared/model/prompt/promptInput";

let queuedLineInputs: PromptInput[] = [];
let queuedWakeups: ScheduledWakeupEvent[] = [];
let pendingLineResolver: ((value: PromptInput) => void) | null = null;
let pendingLineRejecter: ((reason: Error) => void) | null = null;
let pendingEventResolver: ((value: MainRouterEvent) => void) | null = null;
let pendingEventRejecter: ((reason: Error) => void) | null = null;
let awaitingMainInput = false;

/** Reset pending main input and wakeups for a fresh CLI session. */
export function resetMainInputQueue(): void {
  const discarded = queuedLineInputs;
  queuedLineInputs = [];
  queuedWakeups = [];
  pendingLineResolver = null;
  pendingLineRejecter = null;
  pendingEventResolver = null;
  pendingEventRejecter = null;
  awaitingMainInput = false;
  void Promise.all(discarded.map((input) => releasePromptResources(input))).catch(() => undefined);
}

/** Discard queued scheduled wakeups from a previous logical session. */
export function clearQueuedWakeups(): void {
  queuedWakeups = [];
}

/** Atomically drain queued scheduled wakeups (used for mid-turn injection after tool rounds). */
export function drainQueuedWakeups(): ScheduledWakeupEvent[] {
  if (queuedWakeups.length === 0) return [];
  const drained = queuedWakeups;
  queuedWakeups = [];
  return drained;
}

export function enqueueMainInput(value: PromptInput): void {
  const snapshot = copyPromptInput(value);
  if (pendingEventResolver) {
    const resolve = pendingEventResolver;
    pendingEventResolver = null;
    pendingEventRejecter = null;
    resolve({ kind: "user_input", input: snapshot });
    return;
  }
  if (pendingLineResolver) {
    const resolve = pendingLineResolver;
    pendingLineResolver = null;
    pendingLineRejecter = null;
    resolve(snapshot);
    return;
  }
  queuedLineInputs.push(snapshot);
}

/**
 * Enqueue a scheduled wakeup event. If the router is currently awaiting its next event,
 * wake it immediately; otherwise coalesce repeated fires of the same scheduleId so slow
 * turns never accumulate stale wakeups.
 */
export function enqueueWakeupEvent(event: ScheduledWakeupEvent): void {
  if (pendingEventResolver) {
    const resolve = pendingEventResolver;
    pendingEventResolver = null;
    pendingEventRejecter = null;
    resolve(event);
    return;
  }
  const existingIndex = queuedWakeups.findIndex((item) => item.scheduleId === event.scheduleId);
  if (existingIndex >= 0) {
    const previousCount = queuedWakeups[existingIndex]!.coalescedCount ?? 1;
    queuedWakeups[existingIndex] = {
      ...event,
      coalescedCount: previousCount + (event.coalescedCount ?? 1),
    };
  } else {
    queuedWakeups.push(event);
  }
}

/**
 * Reject a blocked top-level `getInput` / `getNextEvent` (used by Ctrl+C run abort). No-op when
 * nothing is waiting. Lets MainCliAgent unwind to exit instead of hanging on the prompt.
 */
export function rejectPendingLineInput(reason: Error): boolean {
  if (pendingEventRejecter) {
    const reject = pendingEventRejecter;
    pendingEventResolver = null;
    pendingEventRejecter = null;
    reject(reason);
    return true;
  }
  if (pendingLineRejecter) {
    const reject = pendingLineRejecter;
    pendingLineResolver = null;
    pendingLineRejecter = null;
    reject(reason);
    return true;
  }
  return false;
}

export function dequeueMainInput(): Promise<PromptInput> {
  const next = queuedLineInputs.shift();
  if (next !== undefined) {
    return Promise.resolve(next);
  }
  return new Promise((resolve, reject) => {
    pendingLineResolver = resolve;
    pendingLineRejecter = reject;
  });
}

/**
 * Dequeue the next router event, always prioritizing user input ahead of queued wakeups.
 */
export function dequeueMainEvent(): Promise<MainRouterEvent> {
  const nextUser = queuedLineInputs.shift();
  if (nextUser !== undefined) {
    return Promise.resolve({ kind: "user_input", input: nextUser });
  }
  const nextWakeup = queuedWakeups.shift();
  if (nextWakeup !== undefined) {
    return Promise.resolve(nextWakeup);
  }
  return new Promise((resolve, reject) => {
    pendingEventResolver = resolve;
    pendingEventRejecter = reject;
  });
}

export function isAwaitingMainInput(): boolean {
  return awaitingMainInput;
}

export function setAwaitingMainInput(value: boolean): void {
  awaitingMainInput = value;
}
