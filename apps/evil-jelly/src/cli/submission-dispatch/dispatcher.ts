import type { MainRouterEvent, ScheduledWakeupEvent } from "../../shared/host/routerEvent";
import {
  assertValidPromptInput,
  isPromptInputSemanticallyEmpty,
  normalizePromptInput,
  type PromptInput,
  promptInputCommandText,
  textPromptInput,
} from "../../shared/model/prompt/promptInput";
import {
  clearQueuedWakeups,
  dequeueMainEvent,
  dequeueMainInput,
  drainQueuedWakeups,
  enqueueMainInput,
  enqueueWakeupEvent,
  isAwaitingMainInput,
  rejectPendingLineInput,
  resetMainInputQueue,
  setAwaitingMainInput,
} from "./mainInputQueue";
import { resetPendingSubmissions } from "./pendingSubmissions";
import { mergeSteersIntoDraft } from "./restoreDraft";
import { clearSteers, drainSteers, enqueueSteer } from "./steerQueue";

export interface SubmissionDispatchPorts {
  interruptTask: (reason: string) => string;
  requestExit: () => void;
  requestRunAbort: (reason: string) => boolean;
  restoreDraft: (draft: PromptInput) => void;
  logSystem: (message: string) => void;
  setInputPhase: (phase: "awaiting" | "working") => void;
  /** Synchronous UI acknowledgement, before runtime preparation or durable recording. */
  onMainInput?: (input: PromptInput) => void;
}

export interface SubmissionDispatcher {
  submit: (input: PromptInput) => void;
  getInput: () => Promise<PromptInput>;
  getNextEvent: () => Promise<MainRouterEvent>;
  enqueueWakeup: (event: ScheduledWakeupEvent) => void;
  drainPendingWakeups: () => ScheduledWakeupEvent[];
  clearPendingWakeups: () => void;
  cancel: (reason: string) => boolean;
}

export interface SubmissionDispatcherOptions {
  /** First line returned without opening the line prompt. */
  seedLine?: string;
  /** Queue submissions as main input before the agent reaches its first getInput call. */
  initiallyAwaitingInput?: boolean;
}

const USER_STOP_REASON = "Stopped by user (/stop or Esc)";

type RunningCommandHandler = (commandText: string) => boolean;
let runningCommandHandler: RunningCommandHandler | null = null;

/** Register commands that are safe to execute without waiting for the active Agent turn. */
export function setRunningCommandHandler(handler: RunningCommandHandler): () => void {
  runningCommandHandler = handler;
  return () => {
    if (runningCommandHandler === handler) runningCommandHandler = null;
  };
}

function abortError(reason: string): Error {
  const error = new Error(reason);
  error.name = "AbortError";
  return error;
}

function normalizedInput(input: PromptInput): PromptInput {
  const normalized = normalizePromptInput(input);
  assertValidPromptInput(normalized);
  return normalized;
}

function restoreSteers(ports: SubmissionDispatchPorts): number {
  const steers = drainSteers();
  const draft = mergeSteersIntoDraft(steers);
  if (draft) {
    ports.restoreDraft(draft);
  }
  return steers.length;
}

export function resetSubmissionDispatch(): void {
  resetMainInputQueue();
  clearSteers();
  resetPendingSubmissions();
  runningCommandHandler = null;
}

export function createSubmissionDispatcher(
  ports: SubmissionDispatchPorts,
  options?: SubmissionDispatcherOptions,
): SubmissionDispatcher {
  let pendingSeed = options?.seedLine !== undefined;
  if (options?.initiallyAwaitingInput) {
    setAwaitingMainInput(true);
  }

  return {
    submit: (rawInput) => {
      const input = normalizedInput(rawInput);
      if (isPromptInputSemanticallyEmpty(input)) return;

      const commandText = promptInputCommandText(input)?.trim();
      const command = commandText?.toLowerCase();
      if (command === "/stop") {
        restoreSteers(ports);
        ports.logSystem(ports.interruptTask(USER_STOP_REASON));
        rejectPendingLineInput(abortError(USER_STOP_REASON));
        return;
      }
      if (isAwaitingMainInput()) {
        ports.onMainInput?.(input);
        enqueueMainInput(input);
        return;
      }
      if (command === "/exit" || command === "exit") {
        ports.requestExit();
        ports.logSystem("Goodbye.");
        const reason = "Stopped by user (exit)";
        ports.requestRunAbort(reason);
        rejectPendingLineInput(abortError(reason));
        return;
      }
      if (
        command === "/clear" ||
        command === "/compress" ||
        command === "/continue" ||
        command === "/resume" ||
        command?.startsWith("/resume ")
      ) {
        ports.logSystem(`${commandText} is not available while the agent is running.`);
        return;
      }
      if (commandText && runningCommandHandler?.(commandText)) {
        return;
      }
      enqueueSteer(input);
    },

    getInput: async () => {
      if (pendingSeed) {
        pendingSeed = false;
        setAwaitingMainInput(false);
        const input = textPromptInput((options?.seedLine ?? "").trim());
        ports.onMainInput?.(input);
        ports.setInputPhase("working");
        return input;
      }
      const pendingSteers = drainSteers();
      if (pendingSteers.length > 0) {
        const [next, ...rest] = pendingSteers;
        for (const input of rest) enqueueMainInput(input);
        setAwaitingMainInput(false);
        ports.onMainInput?.(next!);
        ports.setInputPhase("working");
        return next!;
      }
      ports.setInputPhase("awaiting");
      setAwaitingMainInput(true);
      try {
        const input = await dequeueMainInput();
        ports.onMainInput?.(input);
        ports.setInputPhase("working");
        return input;
      } finally {
        setAwaitingMainInput(false);
      }
    },

    getNextEvent: async () => {
      if (pendingSeed) {
        pendingSeed = false;
        setAwaitingMainInput(false);
        const input = textPromptInput((options?.seedLine ?? "").trim());
        ports.onMainInput?.(input);
        ports.setInputPhase("working");
        return { kind: "user_input", input };
      }
      const pendingSteers = drainSteers();
      if (pendingSteers.length > 0) {
        const [next, ...rest] = pendingSteers;
        for (const input of rest) enqueueMainInput(input);
        setAwaitingMainInput(false);
        ports.onMainInput?.(next!);
        ports.setInputPhase("working");
        return { kind: "user_input", input: next! };
      }
      ports.setInputPhase("awaiting");
      setAwaitingMainInput(true);
      try {
        const event = await dequeueMainEvent();
        if (event.kind === "user_input") {
          ports.onMainInput?.(event.input);
        }
        ports.setInputPhase("working");
        return event;
      } finally {
        setAwaitingMainInput(false);
      }
    },

    enqueueWakeup: (event) => {
      enqueueWakeupEvent(event);
    },

    drainPendingWakeups: () => drainQueuedWakeups(),

    clearPendingWakeups: () => {
      clearQueuedWakeups();
    },

    cancel: (reason) => {
      restoreSteers(ports);
      return rejectPendingLineInput(abortError(reason));
    },
  };
}
