import type { RecentUsage } from "../../../shared/session/recentUsage";
/** Runs one interactive Unified session segment under @rejelly/core. */

import { OPENAI_CHAT_STATE_KIND, OPENAI_RESPONSES_STATE_KIND } from "@rejelly/adapter-openai";
import { type AgentSnapshot, isAbortError, type Message, type ModelAdapter } from "@rejelly/core";
import type { ReviewOptions } from "@rejelly/core/debugger";
import type { McpSessionControl } from "../../../domains/mcp/management/sessionControl";
import {
  MEMORY_RUNTIME_PROVIDER_KEY,
  type SessionMemoryRuntime,
} from "../../../domains/memory/runtime/sessionMemoryRuntime";
import {
  SCHEDULE_RUNTIME_PROVIDER_KEY,
  type SessionScheduleRuntime,
} from "../../../domains/schedule/runtime";
import { LazySessionRecorder } from "../../../domains/session/recorder/lazySessionRecorder";
import { observeSessionRecorder } from "../../../domains/session/recorder/sessionObservationRecorder";
import {
  openSessionRecorder,
  type SessionRecorder,
} from "../../../domains/session/recorder/sessionRecorder";
import { materializeMessageHistory } from "../../../domains/session/repository/sessionMessageMaterializer";
import type {
  SessionBudget,
  SessionContextTokenAnchor,
} from "../../../domains/session/repository/sessionStore";
import {
  SKILL_RUNTIME_PROVIDER_KEY,
  type SkillRuntimeSnapshot,
} from "../../../domains/skills/agent/skillRuntime";
import type { ConversationAgentProps } from "../../../features/unified/conversationRun";
import { env } from "../../../shared/configuration/env";
import { getWorkspaceRoot } from "../../../shared/fs-policy/workspace-context";
import type { EvilJellyBindings } from "../../../shared/host/bindings";
import type { SessionMcpState } from "../../../shared/model/mcp/sessionMcpState";
import { getSessionModelConfiguration } from "../../../shared/model/observation/modelConfiguration";
import { runWithReview } from "../../runtime/runWithReview";
import { generateTraceId } from "../../runtime/traceId";
import { MainCliAgent, type MainCliAgentProps } from "../MainCliAgent";
import type { InteractiveRunControl } from "./runControl";

export interface RunEvilJellyHostOptions {
  runControl: InteractiveRunControl;
  model: ModelAdapter;
  /** Enable Review exporter with default endpoint or custom options. */
  enableReview?: boolean | ReviewOptions;
  /**
   * Injected root snapshot (e.g. from restoreSnapshot + Review trace). When set, runWith restores context before the root agent runs.
   * Defaults enableSnapshot to true so replay/cache semantics match a restore run.
   */
  snapshot?: AgentSnapshot;
  /**
   * Pass-through to runWith. If omitted and snapshot is set, defaults to true (required in production for injection).
   */
  enableSnapshot?: boolean;
  /** Durable session id for local persistence / resume (distinct from the run traceId). */
  sessionId?: string;
  /**
   * New sessions defer file creation until their first durable event. Resumed sessions open
   * eagerly so writer locking and interrupted-turn recovery happen before accepting input.
   */
  sessionStartMode?: "new" | "resumed";
  /** Restored active model context seeded into the agent on resume. */
  seedContext?: Message[];
  /** Cumulative usage carried back from a resumed session, used as the /status base. */
  seedBudget?: SessionBudget;
  seedRecentUsage?: RecentUsage;
  /** Provider-token anchor proven to describe a prefix of seedContext. */
  seedContextTokenAnchor?: SessionContextTokenAnchor;
  /** Session MCP state recovered independently of compacted model history. */
  seedMcpState?: SessionMcpState;
  /** Latest durable interrupted/error Turn available to `/continue`. */
  seedRecovery?: MainCliAgentProps["seedRecovery"];
  /** Resolve non-secret token metadata at submit time. */
  resolveMcpUserInput?: MainCliAgentProps["resolveMcpUserInput"];
  /** Single process-owned MCP runtime provider, borrowed across run segments. */
  mcpProviders?: Record<string, unknown>;
  /** Captures one immutable MCP binding for every model boundary. */
  mcpBindingFactory?: ConversationAgentProps["mcpBindingFactory"];
  /** Interactive lifecycle over the process-owned MCP runtime. */
  mcpSessionControl?: McpSessionControl;
  /** Borrowed process-lifetime loose Skill snapshot, reused across run segments. */
  skillSnapshot?: SkillRuntimeSnapshot;
  /** Fresh read-only Skill scan used by `/skills doctor`; it never replaces skillSnapshot. */
  diagnoseSkills?: MainCliAgentProps["diagnoseSkills"];
  /** Session-scoped persistent-memory runtime; rebuilt at each logical session boundary. */
  memoryRuntime?: SessionMemoryRuntime;
  /** Session-scoped schedule runtime; disposed at each logical session boundary. */
  scheduleRuntime?: SessionScheduleRuntime;
  /**
   * Source trace id when this run replays a mock model (--mock). Tagged onto trace
   * attributes so devtool can tell mock replays (no real LLM calls, zero tokens) apart.
   */
  mockSourceTraceId?: string;
  /** Disable durable session reads/writes for replay-only runs. */
  isolateSessionState?: boolean;
  /** Durable Session writer configuration. Required whenever a durable sessionId is supplied. */
  session?: {
    enabled: true;
    appVersion: string;
    sessionsRoot?: string;
    blobRoot?: string;
  };
}

function formatRunFailure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wasAbortedByRunSignal(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    error instanceof Error &&
    (error.name === "AbortError" || error.message.includes("aborted"))
  );
}

async function openRunSessionRecorder(
  options: RunEvilJellyHostOptions,
  traceId: string,
): Promise<SessionRecorder | undefined> {
  const { model, sessionId, session } = options;
  if (!sessionId || options.isolateSessionState) {
    return undefined;
  }
  if (!session?.enabled) {
    throw new Error("Session configuration is required for durable session execution");
  }
  if (!options.sessionStartMode) {
    throw new Error("Session start mode is required for durable session execution");
  }
  const modelConfiguration = getSessionModelConfiguration(model);
  const recorderOptions = {
    workspaceRoot: getWorkspaceRoot(),
    sessionId,
    traceId,
    originator: "evil-jelly-cli",
    appVersion: session.appVersion,
    modelId: model.id,
    ...(model.provider ? { provider: model.provider } : {}),
    cwd: process.cwd(),
    ...(session.sessionsRoot ? { sessionsRoot: session.sessionsRoot } : {}),
    ...(session.blobRoot ? { blobRoot: session.blobRoot } : {}),
  };
  const openRecorder = () => openSessionRecorder(recorderOptions);
  const recorder =
    options.sessionStartMode === "new"
      ? new LazySessionRecorder(sessionId, traceId, openRecorder)
      : await openRecorder();
  return observeSessionRecorder(recorder, { modelConfiguration });
}

async function endRunSegment(
  recorder: SessionRecorder | undefined,
  input: Parameters<SessionRecorder["endSegment"]>[0],
): Promise<void> {
  if (!recorder || recorder.ended) {
    return;
  }
  await recorder.endSegment(input);
}

async function endRunSegmentBestEffort(
  recorder: SessionRecorder | undefined,
  input: Parameters<SessionRecorder["endSegment"]>[0],
  bindings: EvilJellyBindings,
): Promise<void> {
  try {
    await endRunSegment(recorder, input);
  } catch (error) {
    bindings.logSystemEvent(`\nSession close failed: ${formatRunFailure(error)}\n`);
  }
}

function warnOnProtocolSwitch(messages: Message[], bindings: EvilJellyBindings): void {
  const stateKinds = new Set(
    messages.flatMap((message) => message.provider_state?.map((state) => state.kind) ?? []),
  );
  const ignoredKind =
    env.OPENAI_API_PROTOCOL === "responses" ? OPENAI_CHAT_STATE_KIND : OPENAI_RESPONSES_STATE_KIND;
  if (!stateKinds.has(ignoredKind)) return;

  bindings.logSystemEvent(
    `Compatibility notice: this session contains state from ${ignoredKind}, which is ignored while using ${env.OPENAI_API_PROTOCOL}; standard message history will still be sent.\n`,
  );
}

async function closeRunSessionRecorder(
  recorder: SessionRecorder | undefined,
  bindings: EvilJellyBindings,
): Promise<void> {
  try {
    await recorder?.close();
  } catch (error) {
    bindings.logSystemEvent(`\nSession writer close failed: ${formatRunFailure(error)}\n`);
  }
}

/**
 * Starts one root run. Multi-turn control flow lives inside the agent via reborn().
 * Does not call process.exit - close resources in the caller after this resolves.
 */
export async function runEvilJellyHost(
  bindings: EvilJellyBindings,
  options: RunEvilJellyHostOptions,
): Promise<void> {
  const {
    model,
    snapshot,
    enableSnapshot: enableSnapshotOpt,
    sessionId,
    seedContext,
    seedBudget,
  } = options;
  const enableSnapshot = enableSnapshotOpt ?? (snapshot != null ? true : undefined);
  const providers = {
    ...(options.mcpProviders ?? {}),
    ...(options.skillSnapshot ? { [SKILL_RUNTIME_PROVIDER_KEY]: options.skillSnapshot } : {}),
    ...(options.memoryRuntime ? { [MEMORY_RUNTIME_PROVIDER_KEY]: options.memoryRuntime } : {}),
    ...(options.scheduleRuntime
      ? { [SCHEDULE_RUNTIME_PROVIDER_KEY]: options.scheduleRuntime }
      : {}),
  };
  // One traceId per run segment. A logical session may span several of these across resumes;
  // session.id (below) is what groups them in devtool.
  const traceId = generateTraceId();
  const recorder = await openRunSessionRecorder(options, traceId);
  const runAbortController = new AbortController();
  // Ctrl+C routes here: abort the whole run so the cancel signal reaches the
  // agent tree + teardown and the trace closes before exit.
  const unregisterRunAbort = options.runControl.segment.registerAbort((reason) => {
    if (!runAbortController.signal.aborted) {
      runAbortController.abort(new Error(reason));
    }
  });
  try {
    const preparedSeedContext = seedContext
      ? await materializeMessageHistory(
          seedContext,
          options.session?.blobRoot ? { blobRoot: options.session.blobRoot } : {},
        )
      : undefined;
    if (preparedSeedContext) warnOnProtocolSwitch(preparedSeedContext, bindings);
    await runWithReview({
      model,
      enableReview: options.enableReview,
      run: async () =>
        // Spread the whole host surface: a hand-picked field list silently drops
        // newly added (especially optional) bindings, e.g. showSessionBanner.
        MainCliAgent({
          ...bindings,
          runLoopControl: options.runControl.loop,
          sessionId,
          traceId,
          seedContext: preparedSeedContext,
          seedBudget,
          seedRecentUsage: options.seedRecentUsage,
          seedContextTokenAnchor: options.seedContextTokenAnchor,
          seedMcpState: options.seedMcpState,
          seedRecovery: options.seedRecovery,
          resolveMcpUserInput: options.resolveMcpUserInput,
          sessionBlobRoot: options.session?.blobRoot,
          sessionStorage: options.session
            ? {
                ...(options.session.sessionsRoot
                  ? { sessionsRoot: options.session.sessionsRoot }
                  : {}),
                ...(options.session.blobRoot ? { blobRoot: options.session.blobRoot } : {}),
              }
            : undefined,
          sessionAppVersion: options.session?.appVersion,
          isolateSessionState: options.isolateSessionState,
          sessionRecorder: recorder,
          mcpBindingFactory: options.mcpBindingFactory,
          mcpSessionControl: options.mcpSessionControl,
          diagnoseSkills: options.diagnoseSkills,
        }),
      runWithOptions: {
        snapshot,
        enableSnapshot,
        signal: runAbortController.signal,
        providers: Object.keys(providers).length > 0 ? providers : undefined,
        trace: {
          traceId,
          attributes: {
            "devtool.display_name": "evil-jelly mainCLi",
            ...(sessionId ? { "session.id": sessionId } : {}),
            ...(options.mockSourceTraceId
              ? { "mock.source_trace_id": options.mockSourceTraceId }
              : {}),
            ...(options.skillSnapshot
              ? {
                  "evil_jelly.skills.count": options.skillSnapshot.catalog.size,
                  "evil_jelly.skills.catalog_fingerprint":
                    options.skillSnapshot.catalog.fingerprint,
                }
              : {}),
          },
        },
      },
    });
    await endRunSegment(recorder, { status: "completed", reason: "exit" });
  } catch (error) {
    if (isAbortError(error) || wasAbortedByRunSignal(error, runAbortController.signal)) {
      await endRunSegmentBestEffort(recorder, { status: "interrupted", reason: "abort" }, bindings);
      bindings.logSystemEvent("\nRun interrupted by user.\n");
      return;
    }
    await endRunSegmentBestEffort(
      recorder,
      {
        status: "error",
        reason: "error",
        errorMessage: formatRunFailure(error),
      },
      bindings,
    );
    bindings.logSystemEvent(`\nRun failed: ${formatRunFailure(error)}\n`);
  } finally {
    unregisterRunAbort();
    await closeRunSessionRecorder(recorder, bindings);
  }
}
