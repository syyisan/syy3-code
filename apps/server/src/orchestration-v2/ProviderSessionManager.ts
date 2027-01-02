import { providerGoalEndsWithProcess } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as NodeUtil from "node:util";
import { canTurnOffAgentMcpServer, mcpFailureKey } from "@t3tools/shared/agentTools";
import { mcpVariablesUnsetMessage } from "@t3tools/shared/mcpServersLeftOut";
import { backgroundWorkStoppedMessage } from "@t3tools/shared/backgroundWorkStopped";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  managedCapabilityDenial,
  CommandId,
  isOrchestrationV2WorkActive,
  ModelSelection,
  type OrchestrationV2AppThread,
  type ServerSettings as ServerSettingsValue,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  type ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  type RunId,
  type RuntimeMode,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ProviderTurnId,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { isUnreachableFolder } from "../workspace/WorkspacePaths.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type {
  McpProviderSessionConfig,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import { EMPTY_MCP_PROVIDER_SESSION_TOOLS } from "@t3tools/provider-core/server/mcpSession";
import {
  environmentReferenceNames,
  type ExpandedMcpServers,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { agentTools, resolveAgentTools } from "../mcp/resolveAgentTools.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import { gatewayServesThread } from "../mcp/mcpGatewayPolicy.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as InferenceServerRegistry from "../inference/InferenceServerRegistry.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  cancelledWorkName,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import { pullRequestWatchWillWake } from "./pullRequestWatch.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
/** Each holds hundreds of MB, and several clients can view many threads at once. */
const MAX_VIEWED_IDLE_OWN_PROCESSES = 4;
// Without native resume, a released session comes back as a summary of the thread, so it stays longer.
const NO_NATIVE_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** How much streamed output a crash can lose. Each save stores the whole tail, so keep it rare. */
const LIVE_OUTPUT_SAVE_INTERVAL_MS = 45 * 1000;
/** Leaves the rest of the launcher's 5 s shutdown deadline to the sessions' own cleanup. */
const SHUTDOWN_OUTPUT_SAVE_TIMEOUT_MS = 1_500;
/** Leaves restart recovery room to write within the launcher's 5 s stop deadline. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 3 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
export const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Stopping waits on each shell and child in turn before the unload itself.
const STOP_AND_UNLOAD_THREAD_TIMEOUT_MS = 60 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/**
 * Drivers whose background compaction sends model-facing text that has not passed the evals yet.
 * They compact as if the setting were off; remove a driver here once its evals pass.
 */
const BACKGROUND_COMPACTION_AWAITING_EVALS: ReadonlySet<string> = new Set(["opencode", "pi"]);
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
const EXTENSION_STATUS_PERSIST_INTERVAL_MS = 1_000;
const sameSessionExceptExtensionStatuses = (
  a: OrchestrationV2ProviderSession,
  b: OrchestrationV2ProviderSession,
) =>
  NodeUtil.isDeepStrictEqual(
    { ...a, extensionStatuses: undefined, updatedAt: b.updatedAt },
    { ...b, extensionStatuses: undefined },
  );
const WORKING_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

const ACTIVE_SUBAGENT_STATUSES = OrchestrationV2Subagent.fields.status.literals.filter(
  isOrchestrationV2WorkActive,
);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
export const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "origin" | "status" | "runId" | "completionDelivery">
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

/** An older watch still wakes the thread, but the current goal is not waiting for it. */
const watchRequestedSince = (watch: ThreadPullRequestWatch, since: number) =>
  Date.parse(watch.requestedAt ?? watch.startedAt) >= since;

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<ProviderSessionOpenError>()(
  "ProviderSessionOpenError",
  {
    instanceId: ProviderInstanceId,
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<ProviderSessionLookupError>()(
  "ProviderSessionLookupError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<ProviderSessionCloseError>()(
  "ProviderSessionCloseError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<ProviderSessionReleaseError>()(
  "ProviderSessionReleaseError",
  {
    providerSessionId: ProviderSessionId,
    reason: ProviderSessionReleaseReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<ProviderSessionActivityError>()(
  "ProviderSessionActivityError",
  {
    providerSessionId: ProviderSessionId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly requireExistingSession?: boolean;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ProviderSessionManagerV2Error,
    // Until it closes, another thread's open keeps this process, even after an outside update.
    Scope.Scope
  >;
  readonly get: (
    providerSessionId: ProviderSessionId,
    options?: { readonly touchActivity?: boolean },
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterV2SessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Releases the instances' idle sessions whose release would lose nothing, so an update can
   * replace the files their processes hold. Never stops a turn. Succeeds with how many of the
   * instances' sessions still hold the installation, including while starting or stopping.
   */
  readonly releaseIdleInstances: (
    instanceIds: ReadonlyArray<ProviderInstanceId>,
  ) => Effect.Effect<number>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
    /** Archive, settle and delete leave nothing that could stop the thread's work later. */
    readonly stopBackgroundWork?: boolean;
    /** Tells the user which background work ends with the session, without waking the agent. */
    readonly reportStoppedWork?: boolean;
    readonly handoffProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Holds the session busy for the run's turn while `effect` runs, so a start still waiting on
   * its native fork or checkpoint baseline is not released as idle.
   */
  readonly holdForTurnStart: <A, E, R>(
    input: {
      readonly providerSessionId: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly runOrdinal: number;
    },
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    /** Also ends a process the provider would keep for its next session. */
    readonly retireProcess?: boolean;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  readonly openedCwd: string | null;
  readonly openedRuntimeMode: RuntimeMode;
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly lastDetachedThreadId?: ThreadId;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** From `withSignIns`. */
  readonly openedWithMcpSetup: string | null | undefined;
  readonly mcpSetupByThread: ReadonlyMap<ThreadId, string | null>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly viewedIdlePolicy: ProviderAdapter.ViewedIdlePolicy | undefined;
  /** The adapter that opened the runtime. The registry has another one after a settings change. */
  readonly openedBy: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly eventSubscribers: Ref.Ref<ReadonlyMap<number, SessionSubscriber>>;
  readonly preparingCompactions: Ref.Ref<number>;
  /** Native ids of prepared copies not yet applied or discarded. */
  readonly readyCompactions: Ref.Ref<ReadonlySet<string>>;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly unsavedOutput: UnsavedOutput;
  readonly scope: Scope.Closeable;
  /** Increases with every open, so a late release can tell a replacement took its session id. */
  readonly openGeneration: number;
  readonly idleGeneration: number;
  /** Threads still attaching. An idle release leaves the session to the last one, which restarts it. */
  readonly attachesInProgress: number;
  readonly busyTurns: ReadonlySet<string>;
  readonly idleFiber: Fiber.Fiber<void, never> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<ProviderThreadId, IdleThreadUnload>;
  /** Scopes of the starts and rollbacks using this session, which do not count as busy turns. */
  readonly openScopes: Set<Scope.Scope>;
  /** The machine's address each thread's connection was opened from, to notice that it is dead. */
  readonly internetAddressByThread: Map<ThreadId, string | undefined>;
}

/** Commands whose streamed output is newer than their stored row. */
interface UnsavedOutput {
  readonly commands: Map<string, CommandOutputHub.CommandOutputTarget>;
  saveScheduled: boolean;
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

interface SessionSubscriber {
  readonly queue: Queue.Queue<ProviderSessionEventSignal, Cause.Done>;
  readonly accept: ((event: ProviderAdapter.ProviderAdapterV2Event) => boolean) | undefined;
  /** Resolves when the consumer closes its subscription, after storing what it took. */
  readonly closed: Deferred.Deferred<void>;
  consuming: boolean;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterV2Event }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
    };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly configureMcp?: boolean;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterV2Event,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "subagent.updated":
      return event.sessionScoped === true ? event.subagent.threadId : undefined;
    case "turn_item.updated":
      if (event.sessionScoped === true) return event.turnItem.threadId;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function isLoadKeyFor(
  loadKey: string | undefined,
  providerThread: Parameters<typeof providerThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { providerThread: string }).providerThread ===
      providerThreadRuntimeKey(providerThread)
  );
}

const mcpServersKey = (tools: McpProviderSessionTools): string => JSON.stringify(tools.servers);

const mcpSetupKey = (linkedEnvironments: boolean, tools: McpProviderSessionTools): string =>
  JSON.stringify([
    linkedEnvironments,
    tools.servers,
    tools.disabledSkills,
    tools.disabledAgentMcpServers ?? [],
  ]);

/** Tool settings as configured, before the gateway changes any address. */
interface McpSetup {
  readonly key: string;
  readonly usesServers: boolean;
}

/** Without a sign-in the key stays as configured. */
const mcpSignInsKey = (key: string, signedIn: ReadonlyArray<string>): string =>
  signedIn.length === 0 ? key : JSON.stringify([key, signedIn]);

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterV2SessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
  | AgentPullRequestEnds.AgentPullRequestEnds
  | ThreadViewers.ThreadViewers
  | ThreadCommandExecutor.ThreadCommandExecutor
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const agentPullRequestEnds = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const agentScope = yield* AgentScope;
      const internetAddress = yield* HostProcess.InternetAddress;
      const networkInterfaces = yield* HostProcess.NetworkInterfaces;
      const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
      const hasListeningAgentServerFor = (threadIds: ReadonlySet<ThreadId>) =>
        Option.isNone(portDiscovery) || threadIds.size === 0
          ? Effect.succeed(false)
          : portDiscovery.value
              .hasAgentServerForThreads(threadIds)
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      const platform = yield* HostProcess.Platform;
      const tracksInstallation = (driver: ProviderDriverKind) =>
        platform === "win32" && driver === "antigravity";
      // Labs flag, read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.promptSuggestionsEnabled),
            Effect.orElseSucceed(() => false),
          );
      // Labs flag, read live: Codex picks it up when a thread loads, the others at once.
      const backgroundCompactionEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.backgroundCompactionEnabled),
            Effect.orElseSucceed(() => false),
          );
      const mcpProjectFor = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread) => ({
        id: thread.projectId,
        servers: new Set(
          Object.entries(
            settings.projectSettingsOverrides[thread.projectId]?.mcpServers ?? {},
          ).flatMap(([name, config]) => (config.transport ? [name] : [])),
        ),
        toolOverrides: thread.toolOverrides,
      });
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (threadId: ThreadId) {
          if (Option.isNone(serverSettings))
            return {
              mcpProject: undefined,
              browser: true,
              device: false,
              tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            };
          let settingsRead: ServerSettingsValue | undefined;
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            settingsRead = settings;
            const thread = yield* projectionStore.getThread(threadId);
            const mcp = {
              mcpProject: mcpProjectFor(settings, thread),
              tools: resolveAgentTools(settings, thread.projectId, thread.toolOverrides),
            };
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  // Tool settings are keyed by id, so they apply without the project.
                  ...mcp,
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              ...mcp,
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding browser, device and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills and the agent's own servers belong to the
                // provider: every one still known to be off stays off.
                const lastTools = (yield* mcpSessions.read(threadId))?.tools;
                const lastKnown = lastTools?.disabledSkills ?? [];
                const agentServersOff =
                  settingsRead === undefined
                    ? lastTools?.disabledAgentMcpServers
                    : resolveAgentTools(settingsRead, null).disabledAgentMcpServers;
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  mcpProject: undefined,
                  tools: agentTools([], [...lastKnown, ...threadOff], agentServersOff),
                };
              }),
            ),
          );
        },
      );
      const takesMcpServers = (providerInstanceId: ProviderInstanceId) =>
        registry.get(providerInstanceId).pipe(
          Effect.flatMap((adapter) => adapter.threadTools ?? Effect.succeed({ mcpServers: false })),
          Effect.map(({ mcpServers }) => mcpServers),
          Effect.orElseSucceed(() => false),
        );
      /** Holds server secrets, so it is never logged. */
      const mcpExpansions = new Map<
        ThreadId,
        ExpandedMcpServers & { readonly configured: string; loaded: boolean }
      >();
      /**
       * Fills in the environment variables the servers name. A live session keeps what it started
       * with, so only an open or a native load reads the login shell; an attach reuses the last read.
       */
      const withEnvironmentReferences = Effect.fn(
        "ProviderSessionManagerV2.withEnvironmentReferences",
      )(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        tools: McpProviderSessionTools,
        reason: "open" | "load" | "attach",
      ) {
        const names = environmentReferenceNames(tools.servers);
        if (names.length === 0 || !(yield* takesMcpServers(providerInstanceId))) {
          mcpExpansions.delete(threadId);
          return tools;
        }
        const configured = mcpServersKey(tools);
        const last = mcpExpansions.get(threadId);
        // A load right after the open that read them needs no second read.
        if (
          last?.configured === configured &&
          (reason === "attach" || (reason === "load" && !last.loaded))
        ) {
          if (reason === "load") last.loaded = true;
          return agentTools(last.servers, tools.disabledSkills, tools.disabledAgentMcpServers);
        }
        const environment = yield* HostProcess.Environment;
        const unset = names.filter((name) => environment[name] === undefined);
        const shell: Partial<Record<string, string>> =
          unset.length === 0
            ? {}
            : yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              );
        const expanded = expandEnvironmentReferences(
          tools.servers,
          (name) => environment[name] ?? shell[name],
        );
        mcpExpansions.set(threadId, { ...expanded, configured, loaded: reason === "load" });
        if (expanded.missing.size > 0) {
          yield* Effect.logWarning("Left out MCP servers whose environment variables aren't set.", {
            threadId,
            missing: Object.fromEntries(expanded.missing),
          });
        }
        return agentTools(expanded.servers, tools.disabledSkills, tools.disabledAgentMcpServers);
      });
      /** The notice each thread last got, so a turn repeats it only when the servers change. */
      const unsetMcpVariableNotices = new Map<ThreadId, string>();
      const announceUnsetMcpVariables = Effect.fn(
        "ProviderSessionManagerV2.announceUnsetMcpVariables",
      )(
        function* (
          input: ProviderAdapter.ProviderAdapterV2TurnInput,
          providerInstanceId: ProviderInstanceId,
        ) {
          const { threadId, runId } = input;
          const missing = mcpExpansions.get(threadId)?.missing;
          if (missing === undefined || missing.size === 0) {
            unsetMcpVariableNotices.delete(threadId);
            return;
          }
          const settings = Option.isNone(serverSettings)
            ? undefined
            : yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined));
          const delegated = (yield* mcpSessions.read(threadId))?.subagent === true;
          const listed: Array<string> = [];
          for (const [name, unsetVariables] of missing) {
            const failure = yield* mcpSessions.reportStartup(
              threadId,
              providerInstanceId,
              name,
              { canDisable: true, reason: "unset-variables", unsetVariables },
              { settings },
            );
            if (failure !== undefined) listed.push(mcpFailureKey(failure));
          }
          const message = mcpVariablesUnsetMessage(
            Array.from(missing, ([name, variables]) => `${name} (${variables.join(", ")})`),
          );
          if (unsetMcpVariableNotices.get(threadId) === message) return;
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "turn-item.updated",
                threadId,
                runId,
                nodeId: input.rootNodeId,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  id: idAllocator.derive.runSignalTurnItem({
                    runId,
                    signal: "mcp-variables-unset",
                  }),
                  threadId,
                  runId,
                  nodeId: input.rootNodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  // EventSink allocates the real position, after the run's existing items.
                  ordinal: 0,
                  type: "system_notice",
                  status: "completed",
                  title: "MCP servers left out",
                  message,
                  level: "warning",
                  ...(delegated ? {} : { mcpStartupFailures: listed }),
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
          unsetMcpVariableNotices.set(threadId, message);
        },
        // A turn never waits on or fails over its notice.
        (effect, { threadId }) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Could not report MCP servers left out of a session.", {
                    threadId,
                    cause,
                  }),
            ),
          ),
      );
      /**
       * The settings a provider reads once, as it opens a session or loads a thread, to compare
       * with later ones. null when they could not be read; undefined when MCP is not configured.
       * Holds server secrets, so it is never logged.
       */
      const readMcpSetup = Effect.fn("ProviderSessionManagerV2.readMcpSetup")(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
      ) {
        if (options.configureMcp === false || Option.isNone(serverSettings)) return undefined;
        const { getSettings } = serverSettings.value;
        return yield* Effect.gen(function* () {
          const settings = yield* getSettings;
          const thread = yield* projectionStore.getThread(threadId);
          const adapter = yield* registry.get(providerInstanceId);
          const applies = yield* (
            adapter.threadTools ?? Effect.succeed({ mcpServers: false, skills: false })
          );
          const tools = resolveAgentTools(settings, thread.projectId, thread.toolOverrides);
          return {
            key: mcpSetupKey(settings.linkedEnvironmentsEnabled, {
              servers: applies.mcpServers ? tools.servers : [],
              disabledSkills: applies.skills ? tools.disabledSkills : [],
              disabledAgentMcpServers: (tools.disabledAgentMcpServers ?? []).filter((name) =>
                canTurnOffAgentMcpServer(adapter.driver, name),
              ),
            }),
            usesServers: applies.mcpServers,
          } satisfies McpSetup;
        }).pipe(Effect.orElseSucceed(() => null));
      });
      const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      const mcpGatewayEnabled =
        Option.isSome(serverSettings) &&
        managedCapabilityDenial(serverSettings.value.managedPolicy, "mcpGateway") === undefined;
      const routeThroughGateway = Effect.fn("ProviderSessionManagerV2.routeThroughGateway")(
        function* (credential: McpProviderSessionConfig, tools: McpProviderSessionTools) {
          if (Option.isNone(mcpGateway)) return tools;
          const { threadId } = credential;
          const enabled =
            mcpGatewayEnabled &&
            tools.servers.length > 0 &&
            // A thread that can't be read may be a fenced link's, so it gets no sign-ins.
            (yield* projectionStore.getThread(threadId).pipe(
              Effect.map(gatewayServesThread),
              Effect.orElseSucceed(() => false),
            ));
          return yield* mcpGateway.value.route({
            enabled,
            providerInstanceId: credential.providerInstanceId,
            threadId,
            credentialId: credential.providerSessionId,
            endpoint: credential.endpoint,
            authorizationHeader: credential.authorizationHeader,
            tools,
          });
        },
      );
      const forgetGatewayThread = (threadId: ThreadId) =>
        Option.isSome(mcpGateway) ? mcpGateway.value.forgetThread(threadId) : Effect.void;
      const revokeGatewayCredential = (mcpCredentialId: string | undefined) =>
        Option.isSome(mcpGateway) && mcpCredentialId !== undefined
          ? mcpGateway.value.revokeCredential(mcpCredentialId)
          : Effect.void;
      /**
       * The setup with the servers T3 signs in to. An attach routes the thread again while its
       * provider keeps the addresses it loaded with, so a load records what it was given (`routed`)
       * and later turns compare that with the sign-ins T3 holds now (`routable`).
       */
      const withSignIns = Effect.fn("ProviderSessionManagerV2.withSignIns")(function* (
        threadId: ThreadId,
        setup: McpSetup | null | undefined,
        read: "routed" | "routable",
      ) {
        if (setup === null || setup === undefined) return setup;
        if (!setup.usesServers || Option.isNone(mcpGateway)) return setup.key;
        const { routable, routed } = mcpGateway.value;
        const signedIn = yield* read === "routed" ? routed(threadId) : routable(threadId);
        return mcpSignInsKey(setup.key, signedIn);
      });
      const currentMcpSetup = Effect.fn("ProviderSessionManagerV2.currentMcpSetup")(function* (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
      ) {
        return yield* withSignIns(
          threadId,
          yield* readMcpSetup(threadId, providerInstanceId),
          "routable",
        );
      });
      const layerScope = yield* Effect.scope;
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      let shuttingDown = false;
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const windowsAntigravityScopes = new Map<Scope.Closeable, ProviderInstanceId>();
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const releaseCleanups = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const openGenerations = yield* Ref.make(0);
      /** Kept until the latest open records its release, so an older release still sees it was replaced. */
      const latestOpenGeneration = new Map<string, number>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const isViewed = (entry: LiveSessionEntry, providerThreadId?: ProviderThreadId) => {
        if (providerThreadId === undefined) {
          return [...entry.loadedProviderThreadKeyByThread.keys()].some(threadViewers.isViewed);
        }
        const pending = entry.idleThreadUnloads.get(providerThreadId);
        if (pending === undefined || !threadViewers.isViewed(pending.threadId)) return false;
        // A fresh start can leave several native threads attached to the same app thread.
        const loaded = entry.loadedProviderThreadKeyByThread.get(pending.threadId);
        return loaded !== undefined && isLoadKeyFor(loaded, pending.providerThread);
      };
      const ownProcessPermits = yield* Semaphore.make(MAX_VIEWED_IDLE_OWN_PROCESSES);
      const checkWhenIdle = Effect.fnUntraced(function* (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        check: Effect.Effect<void | "retry">,
        providerThreadId?: ProviderThreadId,
      ) {
        const override = options.idleTimeoutMs ?? runtime.idleTimeoutMs;
        const canResume = runtime.providerSession.capabilities.turns.supportsNativeResume === true;
        const timeout = Math.max(
          1,
          override ?? (canResume ? DEFAULT_IDLE_TIMEOUT_MS : NO_NATIVE_RESUME_IDLE_TIMEOUT_MS),
        );
        const startedAt =
          override === undefined && canResume ? yield* Clock.currentTimeMillis : undefined;
        do {
          yield* Effect.sleep(Duration.millis(timeout));
          while (true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
            if (entry?.runtime !== runtime) return;
            const policy = entry.viewedIdlePolicy;
            if (startedAt === undefined || !policy || !isViewed(entry, providerThreadId)) break;
            const remaining = startedAt + policy.timeoutMs - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) break;
            const wait = policy.invalidated.pipe(
              Effect.timeoutOption(Math.min(timeout, remaining)),
              Effect.map(Option.isNone),
            );
            const keep = entry.supportsMultipleProviderThreads
              ? yield* wait
              : Option.getOrElse(
                  yield* ownProcessPermits.withPermitsIfAvailable(1)(wait),
                  () => false,
                );
            if (!keep) break;
          }
        } while ((yield* check) === "retry");
      });
      const readDelegatedTaskWait = Effect.fn("ProviderSessionManager.readDelegatedTaskWait")(
        function* (threadId: ThreadId) {
          const { thread, subagents } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents"],
            { subagentStatuses: ACTIVE_SUBAGENT_STATUSES },
          );
          const runIds = subagents.flatMap((task) =>
            task.origin === "app_owned" && task.runId !== null ? [task.runId] : [],
          );
          if (runIds.length === 0) return { thread, waiting: false };
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
          return { thread, waiting: delegatedTaskWillWake({ thread, runs, subagents }) };
        },
      );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      /** The enabled inference server this instance is linked to; its sessions get a gateway credential. */
      const linkedInferenceServer = (
        providerInstanceId: ProviderInstanceId,
      ): Effect.Effect<McpSessionRegistry.PinnedInferenceServer | undefined> =>
        Option.isNone(serverSettings)
          ? Effect.undefined
          : serverSettings.value.getSettings.pipe(
              Effect.map((settings) => {
                const id = settings.providerInstances[providerInstanceId]?.inferenceServerId;
                const config = id === undefined ? undefined : settings.inferenceServers[id];
                return id !== undefined && config?.enabled === true ? { id, config } : undefined;
              }),
              Effect.orElseSucceed(() => undefined),
            );
      /** A thread keeps its credential only while that still routes where its link does now. */
      const routesToLink = Effect.fn("ProviderSessionManager.routesToLink")(function* (
        existing: McpProviderSessionConfig,
        link: McpSessionRegistry.PinnedInferenceServer | undefined,
      ) {
        const held = existing.inferenceGateway;
        if (held === undefined || link === undefined) {
          return held === undefined && link === undefined;
        }
        const caller = yield* mcpSessionRegistry.resolveInference(held.token);
        return (
          caller?.serverId === link.id &&
          InferenceServerRegistry.routesAlike(caller.pinned, link.config)
        );
      });
      /** Gives the thread's live credential the servers and switches settings hold now. */
      const refreshMcpTools = (threadId: ThreadId, providerInstanceId: ProviderInstanceId) =>
        mcpPrepareLock.withLock(
          threadId,
          Effect.gen(function* () {
            const { mcpProject, tools: configured } = yield* agentAccessSettings(threadId);
            const tools = yield* withEnvironmentReferences(
              threadId,
              providerInstanceId,
              configured,
              "load",
            );
            const session = yield* mcpSessions.read(threadId);
            if (session !== undefined) {
              yield* mcpSessions.set({
                ...session,
                mcpServersWithoutVariables: mcpExpansions.get(threadId)?.missing ?? new Map(),
                mcpProject,
                tools: yield* routeThroughGateway(session, tools),
              });
            }
          }),
        );
      /** The same for an exclusive runtime about to reopen its agent, which then has this setup. */
      const refreshReopeningAgent = Effect.fn("ProviderSessionManager.refreshReopeningAgent")(
        function* (threadId: ThreadId, providerInstanceId: ProviderInstanceId) {
          const mcpSetup = yield* readMcpSetup(threadId, providerInstanceId);
          yield* refreshMcpTools(threadId, providerInstanceId);
          const openedWithMcpSetup = yield* withSignIns(threadId, mcpSetup, "routed");
          yield* Ref.update(sessions, (current) => {
            const updated = new Map(current);
            for (const [key, entry] of current) {
              if (!entry.supportsMultipleProviderThreads && entry.attachedThreadIds.has(threadId)) {
                updated.set(key, { ...entry, openedWithMcpSetup });
              }
            }
            return updated;
          });
        },
      );
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        reason: "open" | "attach",
      ): Effect.Effect<PreparedMcpCredential> =>
        options.configureMcp === false
          ? mcpSessions
              .clear(threadId)
              .pipe(Effect.as<PreparedMcpCredential>({ mcpCredentialId: undefined, issued: false }))
          : mcpPrepareLock.withLock(
              threadId,
              Effect.gen(function* () {
                // Live providers build MCP clients once; reuse credentials across workspace handoffs.
                const {
                  mcpProject,
                  browser: browserToolsAvailable,
                  device: deviceToolsAvailable,
                  tools: configured,
                } = yield* agentAccessSettings(threadId);
                const tools = yield* withEnvironmentReferences(
                  threadId,
                  providerInstanceId,
                  configured,
                  reason,
                );
                const serverContext = {
                  mcpServersWithoutVariables: mcpExpansions.get(threadId)?.missing ?? new Map(),
                  mcpProject,
                };
                const capabilities = new Set<
                  import("../mcp/McpInvocationContext.ts").McpCapability
                >(["orchestration", "worktree", "pull-requests", "issues"]);
                if (browserToolsAvailable) capabilities.add("preview");
                if (deviceToolsAvailable) capabilities.add("device");
                const backgroundWait = yield* registry.get(providerInstanceId).pipe(
                  Effect.flatMap((adapter) => adapter.getCapabilities()),
                  Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                  Effect.option,
                );
                if (Option.getOrElse(backgroundWait, () => false)) {
                  capabilities.add("background-wait");
                }
                const subagent = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                  Effect.orElseSucceed(() => false),
                );
                const inferenceServer = yield* linkedInferenceServer(providerInstanceId);
                const existing = yield* mcpSessions.read(threadId);
                const keepsRoute =
                  existing !== undefined && (yield* routesToLink(existing, inferenceServer));
                if (existing !== undefined) {
                  // Reserve before async validation so release cannot revoke between validation and reservation.
                  reserveMcpCredential(threadId, existing.providerSessionId);
                  const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                  // Interrupted resolution must release the reservation before the caller learns of it.
                  const resolved = yield* mcpSessionRegistry
                    .resolve(rawToken)
                    .pipe(
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                  if (
                    resolved !== undefined &&
                    resolved.thread.threadId === threadId &&
                    resolved.thread.providerInstanceId === providerInstanceId &&
                    resolved.capabilities.has("preview") === browserToolsAvailable &&
                    resolved.capabilities.has("device") === deviceToolsAvailable &&
                    // A failed capability read cannot tell that the live credential is wrong.
                    (Option.isNone(backgroundWait) ||
                      resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                    // A credential issued while the lineage read failed is replaced once it works.
                    (resolved.thread.subagent === true) === subagent &&
                    keepsRoute
                  ) {
                    // Routing reads the secret store, so an interruption before the caller gets
                    // the credential releases the reservation, as during resolution.
                    yield* routeThroughGateway(existing, tools).pipe(
                      Effect.flatMap((routed) =>
                        mcpSessions.set({ ...existing, ...serverContext, subagent, tools: routed }),
                      ),
                      Effect.onInterrupt(() =>
                        Effect.sync(() =>
                          dropMcpCredentialReservation(threadId, existing.providerSessionId),
                        ),
                      ),
                    );
                    return { mcpCredentialId: existing.providerSessionId, issued: false };
                  }
                  dropMcpCredentialReservation(threadId, existing.providerSessionId);
                }
                // The old bearer's gateway routes end with it, before routing the new one can be
                // interrupted, so its open relays don't outlive the revocation.
                yield* mcpSessionRegistry
                  .revokeThread(threadId)
                  .pipe(Effect.andThen(forgetGatewayThread(threadId)), Effect.uninterruptible);
                const credential = yield* mcpSessionRegistry.issue({
                  threadId,
                  providerInstanceId,
                  browserToolsAvailable,
                  capabilities,
                  subagent,
                  ...(inferenceServer === undefined ? {} : { inferenceServer }),
                });
                yield* mcpSessions.set({
                  ...credential.config,
                  ...serverContext,
                  subagent,
                  tools: yield* routeThroughGateway(credential.config, tools),
                  refreshTools: refreshReopeningAgent(threadId, providerInstanceId),
                  ...(Option.isNone(mcpGateway)
                    ? {}
                    : {
                        gatewaySignInRequired: (server: string) =>
                          mcpGateway.value.signInRequired(threadId, server),
                      }),
                  hasPendingWake: Effect.gen(function* () {
                    // Before the watches: a command gone from here has already ended its watch.
                    const agentEnds = [
                      ...(agentPullRequestEnds.byThread.get(threadId)?.values() ?? []),
                    ];
                    const { thread, waiting } = yield* readDelegatedTaskWait(threadId);
                    if (waiting) return true;
                    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
                    const watches = threadPullRequestsOf(thread).flatMap((link) =>
                      link.watch !== undefined &&
                      pullRequestWatchWillWake(link) &&
                      !agentEnds.some((end) =>
                        AgentPullRequestEnds.endsPullRequest(end, link.number),
                      )
                        ? [link.watch]
                        : [],
                    );
                    if (watches.length === 0) return false;
                    const { runs, providerThreads } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["runs", "providerThreads"],
                      {
                        runStatuses: [],
                        includeLatestExecutedRun: true,
                        providerThreadIds:
                          thread.activeProviderThreadId === null
                            ? []
                            : [thread.activeProviderThreadId],
                      },
                    );
                    // A goal can span several runs, so its own start decides when the provider reports it.
                    const goalStartedAt = providerThreads[0]?.goal?.startedAt;
                    const runStartedAt = runs[0]?.startedAt;
                    const since =
                      goalStartedAt !== undefined
                        ? Date.parse(goalStartedAt)
                        : runStartedAt == null
                          ? undefined
                          : DateTime.toEpochMillis(runStartedAt);
                    return (
                      since !== undefined &&
                      watches.some((watch) => watchRequestedSince(watch, since))
                    );
                  }).pipe(Effect.orElseSucceed(() => false)),
                });
                reserveMcpCredential(threadId, credential.config.providerSessionId);
                return { mcpCredentialId: credential.config.providerSessionId, issued: true };
              }),
            );
      const forgetMcpSession = (threadId: ThreadId) =>
        Effect.suspend(() => {
          mcpExpansions.delete(threadId);
          return mcpSessions.clear(threadId);
        });
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        mcpCredentialId === undefined
          ? mcpSessionRegistry.revokeThread(threadId).pipe(
              Effect.tap(() => forgetGatewayThread(threadId)),
              Effect.tap(() => forgetMcpSession(threadId)),
            )
          : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
              Effect.tap(() => revokeGatewayCredential(mcpCredentialId)),
              Effect.tap(() =>
                Effect.gen(function* () {
                  if ((yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId) {
                    yield* forgetMcpSession(threadId);
                  }
                }),
              ),
            );

      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();

      // Queued events can persist tool calls after the release-time scan, so sweep once the last subscriber drains.
      const shareAfterDrain = (afterDrain: Effect.Effect<void>, subscriberCount: number) => {
        let remaining = subscriberCount;
        return Effect.suspend(() => (--remaining === 0 ? afterDrain : Effect.void));
      };

      // The pump sees every text chunk. Reject unrelated snapshots before waking other runs.
      const publishToSubscribers = Effect.fnUntraced(function* (
        subscribers: LiveSessionEntry["eventSubscribers"],
        event: ProviderAdapter.ProviderAdapterV2Event,
      ) {
        const signal = { type: "event", event } as const;
        for (const { queue, accept } of (yield* Ref.get(subscribers)).values()) {
          if (accept === undefined || accept(event)) yield* Queue.offer(queue, signal);
        }
      });

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery. Consumers
      // store what was already queued first, since it can hold the finished answer.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          return yield* Effect.forEach(subscribers.values(), (subscriber) =>
            (subscriber.consuming ? Effect.void : Queue.clear(subscriber.queue)).pipe(
              Effect.andThen(Queue.interrupt(subscriber.queue)),
              Effect.as(subscriber),
            ),
          );
        },
      );

      const awaitInterruptedSubscribers = Effect.fn(
        "ProviderSessionManager.awaitInterruptedSubscribers",
      )(function* (entry: LiveSessionEntry, subscribers: ReadonlyArray<SessionSubscriber>) {
        const consuming = subscribers.filter((subscriber) => subscriber.consuming);
        const drained = yield* Effect.forEach(consuming, ({ closed }) => Deferred.await(closed), {
          discard: true,
        }).pipe(Effect.timeoutOption(SHUTDOWN_DRAIN_TIMEOUT_MS));
        if (Option.isSome(drained)) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-shutdown-drain-timeout", {
          providerSessionId: entry.runtime.providerSessionId,
          timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        });
        // Restart recovery settles the run from what was stored so far.
        yield* Effect.forEach(consuming, ({ queue }) => Effect.exit(Queue.clear(queue)), {
          discard: true,
        });
      });

      // A provider-announced Stop lets consumers drain queued events before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: Fiber.Fiber<void, never> | null) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
        readonly onlyIf?: Effect.Effect<boolean>;
        readonly append?: ReadonlyArray<OrchestrationV2DomainEvent>;
        readonly replaceProviderSessionSequences?: ReadonlyArray<number>;
      }) {
        const now = yield* DateTime.now;
        const sessionEvents = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId: input.runtime.providerSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        const events = [...sessionEvents, ...(input.append ?? [])];
        if (events.length === 0) return [];
        return yield* eventSink.write({
          events,
          ...(input.onlyIf === undefined ? {} : { onlyIf: input.onlyIf }),
          ...(input.replaceProviderSessionSequences?.length
            ? { replaceProviderSessionSequences: input.replaceProviderSessionSequences }
            : {}),
        });
      });

      const makeDetachEvent = Effect.fn("ProviderSessionManager.makeDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
          readonly threadId: ThreadId;
          readonly reason?: string;
        }) {
          const now = yield* DateTime.now;
          return {
            id: yield* idAllocator.allocate.event({
              threadId: input.threadId,
              providerSessionId: input.runtime.providerSessionId,
            }),
            type: "provider-session.detached",
            threadId: input.threadId,
            driver: input.runtime.driver,
            providerInstanceId: input.runtime.instanceId,
            occurredAt: now,
            payload: {
              providerSessionId: input.runtime.providerSessionId,
              detachedAt: now,
              ...(input.reason === undefined ? {} : { reason: input.reason }),
            },
          } satisfies OrchestrationV2DomainEvent;
        },
      );

      const writeIdleDetachEvent = Effect.fn("ProviderSessionManager.writeIdleDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
          readonly threadId: ThreadId;
        }) {
          yield* eventSink.write({
            events: [
              yield* makeDetachEvent({
                ...input,
                reason: "Idle thread unloaded from the shared provider session.",
              }),
            ],
          });
        },
      );

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const payload: OrchestrationV2ProviderSession = {
          ...input.entry.runtime.providerSession,
          status: releaseStatusFor(input.reason),
          ...(input.entry.runtime.providerSession.extensionStatuses === undefined
            ? {}
            : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        // The scope close runs outside the open lock, so the id may have reopened meanwhile. The
        // projection keeps one status per session id: only the latest open records its release,
        // checked in the write transaction so a replacement's status cannot commit in between.
        const key = sessionKey(input.entry.runtime.providerSessionId);
        const isLatestOpen = Effect.sync(
          () => latestOpenGeneration.get(key) === input.entry.openGeneration,
        );
        const { attachedThreadIds, lastDetachedThreadId } = input.entry;
        // With every thread detached, the status still needs a thread to persist through;
        // detaching it again in the same write keeps live clients from re-adding the session.
        const viaDetached = attachedThreadIds.size === 0 && lastDetachedThreadId !== undefined;
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: viaDetached ? [lastDetachedThreadId] : attachedThreadIds,
          type: "provider-session.updated",
          payload,
          onlyIf: isLatestOpen,
          ...(viaDetached
            ? {
                append: [
                  yield* makeDetachEvent({
                    runtime: input.entry.runtime,
                    threadId: lastDetachedThreadId,
                  }),
                ],
              }
            : {}),
        });
        // Compare and clear in one step: a replacement may publish its generation if this fiber yields.
        yield* Effect.sync(() => {
          if (latestOpenGeneration.get(key) === input.entry.openGeneration) {
            latestOpenGeneration.delete(key);
          }
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
          readonly reportStoppedWork?: boolean;
        }) {
          const recordsLostWork =
            input.reason === "runtime_error" || input.reportStoppedWork === true;
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            // Without the filter this also reads the provider thread of every subagent the thread ever had.
            const { providerThreads: sessionThreads } = yield* projectionStore.getThreadRecords(
              threadId,
              ["providerThreads"],
              { providerThreadSessionId: providerSessionId },
            );
            // A run cut off here decides its own goal, which its continuation can still pursue.
            const activeRuns = sessionThreads.some(providerGoalEndsWithProcess)
              ? (yield* projectionStore.getThreadRecords(threadId, ["runs"], {
                  runStatuses: ["preparing", "starting", "running", "waiting"],
                })).runs
              : [];
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              recordsLostWork && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of sessionThreads) {
              const noteLostWork = recordsLostWork && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                driver: providerThread.driver,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                endedGoal:
                  providerGoalEndsWithProcess(providerThread) &&
                  !activeRuns.some((run) => run.providerThreadId === providerThread.id)
                    ? providerThread.goal
                    : undefined,
                lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        providerSessionId,
        providerThreadId,
        taskIds,
        endedGoal,
      }: ReleasedProviderThread) {
        if (taskIds.size === 0 && endedGoal == null) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["providerThreads"],
            { providerThreadIds: [providerThreadId] },
          );
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          );
          const tasks = providerThread?.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          const goalEnded =
            endedGoal != null && providerThread?.goal?.objective === endedGoal.objective;
          if (providerThread === undefined || (remaining.length === tasks.length && !goalEnded))
            return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  ...(remaining.length === tasks.length
                    ? {}
                    : { pendingBackgroundTasks: remaining }),
                  ...(goalEnded ? { goal: null } : {}),
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed) return;
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: {
                // The row holds only a command's first output; the rest ends with the process.
                ...(yield* commandOutput.withLiveOutput(item)),
                status: "interrupted",
                completedAt: now,
                updatedAt: now,
              },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Rows keep only a command's first output while the rest streams from memory, so store the
      // tail before that memory goes. The row stays running: its process may outlive this session.
      const saveLiveOutput = Effect.fn("ProviderSessionManager.saveLiveOutput")(function* (
        entry: LiveSessionEntry,
      ) {
        const { providerSessionId, driver, instanceId } = entry.runtime;
        const { commands } = entry.unsavedOutput;
        const save = Effect.fnUntraced(function* (
          key: string,
          target: CommandOutputHub.CommandOutputTarget,
        ) {
          // Only a rejected write reads again: the row changed since, or has just settled.
          for (let attempt = 0; attempt < 3; attempt++) {
            const item = yield* projectionStore.getTurnItem(target);
            if (
              item?.type === "command_execution" &&
              item.output === undefined &&
              isOrchestrationV2WorkActive(item.status)
            ) {
              // This provider's running rows hold no output, or the first one is still on its way.
              return;
            }
            commands.delete(key);
            if (item?.type !== "command_execution") return;
            const live = yield* commandOutput.withLiveOutput(item);
            if (live.output === item.output) return;
            const now = yield* DateTime.now;
            const { committed } = yield* eventSink
              .writeIfTurnItemUnchanged({
                expected: item,
                events: [
                  {
                    id: yield* idAllocator.allocate.event({
                      threadId: item.threadId,
                      providerSessionId,
                    }),
                    type: "turn-item.updated",
                    threadId: item.threadId,
                    ...(item.runId === null ? {} : { runId: item.runId }),
                    ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
                    driver,
                    providerInstanceId: instanceId,
                    occurredAt: now,
                    payload: { ...live, updatedAt: now },
                  },
                ],
              })
              .pipe(Effect.onError(() => Effect.sync(() => commands.set(key, target))));
            if (committed) return;
            commands.set(key, target);
          }
        });
        yield* Effect.forEach(
          [...commands],
          ([key, target]) =>
            save(key, target).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.live-command-output-save-failed", {
                  providerSessionId,
                  itemId: target.itemId,
                  cause,
                }),
              ),
            ),
          { discard: true },
        );
      });

      // A queued update can hold a command's first output, or an older one that would replace the
      // tail, so the tail is saved after them, in what is left of their time.
      const storeBeforeShutdown = Effect.fn("ProviderSessionManager.storeBeforeShutdown")(
        function* (entry: LiveSessionEntry, subscribers: ReadonlyArray<SessionSubscriber>) {
          const startedAt = yield* Clock.currentTimeMillis;
          yield* awaitInterruptedSubscribers(entry, subscribers);
          const left = startedAt + SHUTDOWN_DRAIN_TIMEOUT_MS - (yield* Clock.currentTimeMillis);
          if (left <= 0) return;
          yield* saveLiveOutput(entry).pipe(
            Effect.timeoutOption(Math.min(left, SHUTDOWN_OUTPUT_SAVE_TIMEOUT_MS)),
          );
        },
      );

      const noteUnsavedOutput = (
        entry: LiveSessionEntry,
        { threadId, itemId }: CommandOutputHub.CommandOutputTarget,
      ) =>
        Effect.suspend(() => {
          const { unsavedOutput } = entry;
          unsavedOutput.commands.set(itemId, { threadId, itemId });
          if (unsavedOutput.saveScheduled) return Effect.void;
          unsavedOutput.saveScheduled = true;
          return Effect.sleep(Duration.millis(LIVE_OUTPUT_SAVE_INTERVAL_MS)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                unsavedOutput.saveScheduled = false;
                return saveLiveOutput(entry);
              }),
            ),
            Effect.forkIn(layerScope),
            Effect.asVoid,
          );
        });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              (subagent.parked !== true && !isOrchestrationV2WorkActive(subagent.status)) ||
              DateTime.isGreaterThan(
                subagent.parked ? subagent.updatedAt : (subagent.startedAt ?? subagent.updatedAt),
                releasedAt,
              )
            ) {
              return false;
            }
            // Record and item are written together; a record without a live item lost its end.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.providerThreadId === providerThreadId;
          });
          if (cutOff.length === 0) return { subagents: [], turnItems, nodes: [] };
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: cutOff.map((subagent) => subagent.id),
          });
          // A parked worker's item is idle. Its parent-side node still identifies the owner.
          const owned = cutOff.filter(
            (subagent) =>
              !subagent.parked ||
              nodes.some(
                (node) => node.id === subagent.id && node.providerThreadId === providerThreadId,
              ),
          );
          return { subagents: owned, turnItems, nodes };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection: pending,
              subagentId: subagent.id,
              status: "interrupted",
              now,
              emitted: [],
              allocateEventId,
            });
            if (!subagent.parked && subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    projection: child,
                    status: "interrupted",
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      // Work the user's own new conversation ended is recorded too, but shown to the user instead:
      // a wake would take turns outside that conversation.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedProviderThread,
            "threadId" | "providerSessionId" | "providerThreadId" | "lostTasks" | "lostItems"
          >,
          tellUser = false,
        ) {
          const { threadId, providerSessionId, lostTasks, lostItems } = released;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              providerThreadId: released.providerThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const providerThreadId = awaitingProviderThreadId(item, runs);
              return work === undefined || providerThreadId == null
                ? []
                : [{ providerThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = latestStartedRun(runs, providerThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            if (tellUser) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "turn-item.updated",
                threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: {
                  id: idAllocator.derive.runSignalTurnItem({
                    runId: run.id,
                    signal: "background-work-stopped",
                  }),
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  // EventSink allocates the real position, after the run's existing items.
                  ordinal: 0,
                  type: "system_notice",
                  status: "completed",
                  title: "Background work stopped",
                  message: backgroundWorkStoppedMessage(
                    mergeRestartCancelledBackgroundWork(work).map(cancelledWorkName),
                  ),
                  level: "warning",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              });
              continue;
            }
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: run.id,
                cause: "provider_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
        reportStoppedWork: boolean,
      ) =>
        Effect.forEach(
          released,
          (providerThread) =>
            writeReleasedRosterEvents(providerThread).pipe(
              Effect.andThen(writeReleasedToolCallEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedSubagentEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedWorkNote(providerThread, reportStoppedWork)),
            ),
          { discard: true },
        );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
        readonly reportStoppedWork?: boolean;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(
                input.releasedProviderThreads,
                input.releasedAt,
                input.reportStoppedWork === true,
              ),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(providerSessionId, writeReleaseRecords(input)),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          // oxlint-disable-next-line t3code/no-unbounded-retry -- release records must land or stale sessions and approvals stay; runs in the releaseRecordRetries fiber set until its scope closes
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<void, E, R>) =>
          release.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleGeneration?: number;
          readonly keepIfOpening?: boolean;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  input.onlyIfIdleGeneration !== undefined &&
                  (existing.busyTurns.size > 0 ||
                    existing.idleGeneration !== input.onlyIfIdleGeneration)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (input.keepIfOpening === true &&
                    (existing.openScopes.size > 0 || existing.attachesInProgress > 0)) ||
                  (own !== undefined &&
                    [...existing.busyTurns].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Set(
                      [...existing.busyTurns].filter((turnKey) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly reportStoppedWork?: boolean;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleGeneration?: number;
        readonly keepIfOpening?: boolean;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly retireProcess?: boolean;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterV2Error>;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              // @effect-diagnostics-next-line effectFnOpportunity:off
              onSome: (entry) =>
                Effect.gen(function* () {
                  // First, so a session opened while this one closes gets a new process.
                  if (input.retireProcess === true) {
                    yield* entry.runtime.retireProcess ?? Effect.void;
                  }
                  const detachedThread = {
                    ...(input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId }),
                    ...(input.reportStoppedWork === undefined
                      ? {}
                      : { reportStoppedWork: input.reportStoppedWork }),
                  };
                  const releasedProviderThreads = yield* readReleasedProviderThreads({
                    entry,
                    reason: input.reason,
                    ...detachedThread,
                  });
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  // Ending these rows stores their output too.
                  const endsToolCalls = releasedProviderThreads.length > 0;
                  const afterDrain = Effect.forEach(
                    releasedProviderThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(
                    logReleaseFailure(input.providerSessionId),
                    Effect.andThen(endsToolCalls ? Effect.void : saveLiveOutput(entry)),
                  );
                  let interrupted: ReadonlyArray<SessionSubscriber> = [];
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    interrupted = yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const [closeExit] = yield* Effect.all(
                    [
                      closeScopeWithin(entry.scope, {
                        providerSessionId: input.providerSessionId,
                        reason: input.reason,
                      }),
                      input.reason === "server_shutdown"
                        ? storeBeforeShutdown(entry, interrupted)
                        : Effect.void,
                    ],
                    { concurrency: 2 },
                  );
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedProviderThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(writeReleaseRecords(records));
                  // Without subscribers nothing ran `afterDrain`.
                  if (input.reason !== "server_shutdown") yield* saveLiveOutput(entry);
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* recorded;
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                }),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                // Revoke recorded credentials after process death, except those held by live replacements.
                Ref.get(sessions).pipe(
                  Effect.flatMap((current) =>
                    Effect.forEach(
                      entry.mcpCredentialIdByThread,
                      ([threadId, mcpCredentialId]) => {
                        // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                        const heldElsewhere =
                          isMcpCredentialReserved(threadId, mcpCredentialId) ||
                          Array.from(current.values()).some(
                            (other) =>
                              other !== entry &&
                              (other.attachedThreadIds.has(threadId) ||
                                other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                          );
                        return heldElsewhere
                          ? Effect.void
                          : clearMcpSession(threadId, mcpCredentialId);
                      },
                      { discard: true },
                    ),
                  ),
                ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
          // The session has left the live map, so nothing else would finish an interrupted release.
          Effect.uninterruptible,
        );

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly generation: number;
          /** For a caller that waits: keeps a session with pending work instead of checking again. */
          readonly keepIfPending?: true;
        }): Effect.fn.Return<void | "retry"> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.attachesInProgress > 0 ||
            entry.idleGeneration !== input.generation
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingRuntimeWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(input.keepIfPending === true)),
                );
          // Closing a session stops its agent scope and descendant tracker, which would kill a
          // dev server the agent started while its thread is still active.
          const hasListeningAgentServer = yield* hasListeningAgentServerFor(
            entry.attachedThreadIds,
          );
          const holdsSkillHooks =
            probedRuntime.holdsSkillHooks !== undefined && (yield* probedRuntime.holdsSkillHooks);
          const hasPendingWork =
            hasPendingRuntimeWork ||
            hasListeningAgentServer ||
            holdsSkillHooks ||
            // Releasing the session drops its background copies, while preparing and once ready.
            (yield* Ref.get(entry.preparingCompactions)) > 0 ||
            (yield* Ref.get(entry.readyCompactions)).size > 0 ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            ) ||
            // agy resumed in a new process tells the agent that a restart stopped its subagents.
            // Runtimes without their own idle time still close, so waiting parents free memory.
            (probedRuntime.idleTimeoutMs !== undefined &&
              Option.isSome(
                yield* Effect.findFirst(entry.attachedThreadIds, (threadId) =>
                  readDelegatedTaskWait(threadId).pipe(
                    Effect.map(({ waiting }) => waiting),
                    Effect.orElseSucceed(() => false),
                  ),
                ),
              ));
          if (hasPendingWork) {
            if (input.keepIfPending === true) return;
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            // Closing the process would kill work that ends with it (or a listening agent dev server,
            // or a skill's hooks), so only cap pins it would survive.
            const processBound =
              hasPendingRuntimeWork && probedRuntime.backgroundTasksEndWithProcess === true;
            if (
              hasListeningAgentServer ||
              holdsSkillHooks ||
              processBound ||
              now - pinnedSinceMs < maxIdlePinMs
            ) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleGeneration !== input.generation ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
                ...(hasListeningAgentServer ? { listeningAgentServer: true } : {}),
                ...(holdsSkillHooks ? { skillHooks: true } : {}),
              });
              return "retry";
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([providerThreadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleGeneration atomically when removing the entry.
          // Once the entry is gone only this release can end its process, so it outlives a caller
          // that is stopped; the caller itself stops without waiting for the process to close.
          const release = yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            // The idle timer is the caller unless another start asked; left alone, it could later
            // release the session that replaces this one.
            cancelIdleFiber: input.keepIfPending === true,
            onlyIfIdleGeneration: input.generation,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
            Effect.forkIn(layerScope),
          );
          yield* Fiber.join(release);
        },
      );

      // An open connection dies when its network is gone, or when a tunnel (an interface without a
      // hardware address) takes over or ends. It usually lives on between two network cards.
      // A sandbox can forbid the list, and then no connection counts as dead.
      const areOnNetworkCards = (...addresses: ReadonlyArray<string | undefined>) =>
        Effect.sync(() => {
          const entries = Object.values(networkInterfaces()).flat();
          const cards = entries.filter((entry) => entry?.mac !== "00:00:00:00:00:00");
          return addresses.every((address) => cards.some((card) => card?.address === address));
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));

      /** Whether a start or rollback other than the caller's uses this session. */
      const isOpenedElsewhere = (entry: LiveSessionEntry, openScope: Scope.Scope) =>
        [...entry.openScopes].some((scope) => scope !== openScope);

      // After a network change an agent waits minutes for an answer on its dead connection. This runs
      // the idle release now, with its guards for background work and dev servers, but never waits
      // for them: the turn that asks for it is held up meanwhile.
      const dropIdleConnection = Effect.fn("ProviderSessionManager.dropIdleConnection")(function* (
        providerSessionId: ProviderSessionId,
        threadId: ThreadId,
        openScope: Scope.Scope,
      ) {
        const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
        if (entry === undefined) return;
        if (!entry.supportsMultipleProviderThreads) {
          if (isOpenedElsewhere(entry, openScope)) return;
          return yield* releaseIfStillIdle({
            providerSessionId,
            generation: entry.idleGeneration,
            keepIfPending: true,
          });
        }
        for (const [providerThreadId, { threadId: owner, generation }] of entry.idleThreadUnloads) {
          if (owner !== threadId) continue;
          yield* unloadIdleThread({
            providerSessionId,
            threadId,
            providerThreadId,
            generation,
            keepIfPending: true,
          });
        }
      });

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress is never cut off; only work that outlives the process
      // and went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const entry = (yield* Ref.get(sessions)).get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        const replaced = yield* Effect.gen(function* () {
          let generation: number | undefined;
          const idleFiber = yield* checkWhenIdle(
            entry.runtime,
            Effect.suspend(() =>
              generation === undefined
                ? Effect.void
                : releaseIfStillIdle({ providerSessionId, generation }),
            ),
          ).pipe(Effect.forkIn(layerScope));
          // Advance the generation before cancelling the previous timer: a release already waiting
          // to remove the session defers the interrupt, and would then stop before closing it.
          return yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (latestEntry?.runtime !== entry.runtime || latestEntry.busyTurns.size > 0) {
              return [idleFiber, latest] as const;
            }
            generation = latestEntry.idleGeneration + 1;
            const updated = new Map(latest);
            updated.set(key, {
              ...latestEntry,
              idleGeneration: generation,
              idleFiber,
              ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
            });
            return [latestEntry.idleFiber, updated] as const;
          });
        }).pipe(Effect.uninterruptible);
        yield* cancelIdleFiber(replaced);
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(sessions, (current) => {
            const entry = current.get(sessionKey(input.providerSessionId));
            if (entry === undefined || entry.attachedThreadIds.has(input.threadId)) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            // Clearing the idle fiber keeps a pending idle release from removing the session
            // while the attach yields; finishAttach schedules a fresh one when the last is done.
            updated.set(sessionKey(input.providerSessionId), {
              ...entry,
              attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
              // A release already waiting to remove the session cannot be interrupted; this stops it.
              idleGeneration: entry.idleGeneration + 1,
              attachesInProgress: entry.attachesInProgress + 1,
              idleFiber: null,
            });
            return [{ runtime: entry.runtime, idleFiber: entry.idleFiber }, updated] as const;
          }),
        );

      const finishAttach = (
        providerSessionId: ProviderSessionId,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined || entry.runtime !== runtime) return [false, current] as const;
          const attachesInProgress = entry.attachesInProgress - 1;
          const updated = new Map(current);
          updated.set(key, { ...entry, attachesInProgress });
          return [attachesInProgress === 0, updated] as const;
        }).pipe(
          Effect.flatMap((last) =>
            last ? scheduleIdleRelease(providerSessionId).pipe(Effect.ignore) : Effect.void,
          ),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const mcpSetupByThread = new Map(entry.mcpSetupByThread);
          mcpSetupByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
            mcpSetupByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      /** Pass the setting read before a native load; cache hits keep the earlier record. */
      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
        readonly mcpSetup: string | null | undefined;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry?.runtime !== input.runtime || !entry.attachedThreadIds.has(input.threadId)) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const mcpSetupByThread = new Map(entry.mcpSetupByThread);
          if (input.mcpSetup !== undefined && !mcpSetupByThread.has(input.threadId)) {
            mcpSetupByThread.set(input.threadId, input.mcpSetup);
          }
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            loadedProviderThreadKeyByThread,
            mcpSetupByThread,
          });
          return updated;
        });

      /** A shared session keeps its threads attached, so each load reads the thread's tools again. */
      const loadNatively = Effect.fn("ProviderSessionManager.loadNatively")(function* <A, E>(
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        threadId: ThreadId,
        load: Effect.Effect<A, E>,
      ) {
        const mcpSetup = yield* readMcpSetup(threadId, runtime.instanceId);
        if (
          mcpSetup !== undefined &&
          runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession
        ) {
          yield* refreshMcpTools(threadId, runtime.instanceId);
        }
        const loadedSetup = yield* withSignIns(threadId, mcpSetup, "routed");
        return { loaded: yield* load, mcpSetup: loadedSetup };
      });

      const ensureThreadAttached = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
      }) =>
        Effect.suspend(() => {
          let attachedTo: ProviderAdapter.ProviderAdapterV2SessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let reservationDropped = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const attached = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((result) =>
                Effect.sync(() => {
                  attachedTo = result?.runtime;
                }),
              ),
              Effect.uninterruptible,
            );
            if (attached !== undefined) {
              yield* cancelIdleFiber(attached.idleFiber);
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.providerInstanceId,
                "attach",
              );
              preparedForCleanup = prepared;
              if (prepared.mcpCredentialId !== undefined) {
                const mcpCredentialId = prepared.mcpCredentialId;
                const attachedStill = yield* Ref.modify(sessions, (current) => {
                  const key = sessionKey(input.providerSessionId);
                  const entry = current.get(key);
                  if (entry === undefined) return [false, current] as const;
                  const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                  mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                  const updated = new Map(current);
                  updated.set(key, { ...entry, mcpCredentialIdByThread });
                  return [entry.attachedThreadIds.has(input.threadId), updated] as const;
                });
                // Detached while preparing: its detach found no route to end, so this does.
                if (!attachedStill) yield* revokeGatewayCredential(mcpCredentialId);
              }
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry !== undefined) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              attachedTo === undefined
                ? Effect.void
                : removeThreadAttachment({ ...input, runtime: attachedTo }).pipe(
                    Effect.andThen(
                      Effect.suspend(() => {
                        dropReservation();
                        if (preparedForCleanup === undefined) return Effect.void;
                        const { issued, mcpCredentialId } = preparedForCleanup;
                        const attachedRuntime = attachedTo;
                        return Ref.get(sessions).pipe(
                          Effect.flatMap((current) =>
                            (mcpCredentialId !== undefined &&
                              isMcpCredentialReserved(input.threadId, mcpCredentialId)) ||
                            Array.from(current.values()).some(
                              (other) =>
                                other.runtime !== attachedRuntime &&
                                (other.attachedThreadIds.has(input.threadId) ||
                                  (mcpCredentialId !== undefined &&
                                    other.mcpCredentialIdByThread.get(input.threadId) ===
                                      mcpCredentialId)),
                            )
                              ? Effect.void
                              : issued
                                ? clearMcpSession(input.threadId, mcpCredentialId)
                                : // Live processes may hold a reused credential, so it stays; the
                                  // route this attempt restored for the thread does not.
                                  revokeGatewayCredential(mcpCredentialId),
                          ),
                        );
                      }),
                    ),
                  ),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                attachedTo === undefined
                  ? Effect.void
                  : finishAttach(input.providerSessionId, attachedTo),
              ),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Set(entry.busyTurns).add(turnKey),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const matched = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [false, current] as const;
              }
              const busyTurns = new Set(entry.busyTurns);
              busyTurns.delete(busyTurnKey(providerThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return [true, updated] as const;
            });
            if (!matched) return;
            yield* scheduleIdleReleaseInternal(providerSessionId);
            yield* scheduleThreadUnload(providerSessionId, providerThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(providerThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(providerThreadId);
          else idleThreadUnloads.set(providerThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      // Never repeats, so a timer of an earlier load cannot unload a later one.
      let unloadGeneration = 0;

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            entry.exposedRuntime.unloadThread === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const previous = yield* updateIdleThreadUnload(
            input.providerSessionId,
            input.providerThread.id,
            () => ({
              threadId: input.threadId,
              providerThread: input.providerThread,
              generation: ++unloadGeneration,
              fiber: null,
            }),
          );
          yield* cancelIdleFiber(previous?.fiber ?? null);
        },
      );

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const pending = entry.idleThreadUnloads.get(providerThreadId);
          if (pending === undefined) return;
          const generation = ++unloadGeneration;
          const fiber = yield* checkWhenIdle(
            entry.runtime,
            unloadIdleThread({
              providerSessionId,
              threadId: pending.threadId,
              providerThreadId,
              generation,
            }),
            providerThreadId,
          ).pipe(Effect.forkIn(layerScope));
          const previous = yield* updateIdleThreadUnload(
            providerSessionId,
            providerThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // terminal one is archived once its delivery is settled or disposed.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // The task record of a child from a linked environment is there, and its result is read
          // from the projection here, so only its own work decides.
          if (thread.delegatedFrom != null) {
            const status = runs.at(-1)?.status;
            return status === undefined ||
              (status !== "queued" && !WORKING_RUN_STATUSES.includes(status))
              ? "ready"
              : undefined;
          }
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            (task.status !== "completed" &&
              task.status !== "failed" &&
              task.status !== "cancelled" &&
              task.status !== "interrupted")
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" || delivery === "disposed"
            ? "ready"
            : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      // The projection includes native children owned by other app threads;
      // lock each owner so an attached child stays loaded and later attaches wait.
      const unloadUnattachedProviderThreads = Effect.fn(
        "ProviderSessionManager.unloadUnattachedProviderThreads",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
        readonly unloadThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["unloadThread"];
        readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
        /** Unloading kills background terminals, so a handoff keeps a busy child loaded. */
        readonly keepWithPendingWork: boolean;
        readonly stopBackgroundWork: boolean;
      }) {
        const { stopBackgroundWork, unloadThread } = input;
        if (unloadThread === undefined) return;
        const key = sessionKey(input.providerSessionId);
        for (const providerThread of input.providerThreads) {
          if (providerThread.nativeThreadRef === null) continue;
          const ownerThreadId = providerThread.appThreadId ?? input.threadId;
          yield* threadAttachment.withLock(
            threadAttachmentKey({
              providerSessionId: input.providerSessionId,
              threadId: ownerThreadId,
            }),
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(key);
              if (entry?.runtime !== input.runtime || entry.attachedThreadIds.has(ownerThreadId)) {
                return;
              }
              if (
                input.keepWithPendingWork &&
                (providerThread.ownerNodeId !== null || ownerThreadId !== input.threadId) &&
                entry.runtime.hasPendingBackgroundWorkForThread !== undefined &&
                (yield* entry.runtime
                  .hasPendingBackgroundWorkForThread(providerThread)
                  .pipe(Effect.orElseSucceed(() => true)))
              ) {
                return;
              }
              // Detaching cancels the idle unload, so archive a delivered child here instead.
              const archive = (yield* delegatedChildArchive(ownerThreadId)) === "ready";
              // Every parent detach walks every child it ever had; an archived one is done.
              if (archive && entry.runtime.isThreadArchived?.(providerThread) === true) return;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread,
                  ...(archiveThread ? { archive: true } : {}),
                  ...(stopBackgroundWork ? { stopBackgroundWork } : {}),
                }).pipe(
                  Effect.timeout(
                    stopBackgroundWork
                      ? STOP_AND_UNLOAD_THREAD_TIMEOUT_MS
                      : UNLOAD_THREAD_TIMEOUT_MS,
                  ),
                );
              yield* unload(archive).pipe(
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.detach-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: ownerThreadId,
                        providerThreadId: providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
                ),
              );
            }),
          );
        }
      });

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
          /** For a caller that waits: keeps a thread with pending work instead of checking again. */
          readonly keepIfPending?: true;
        }): Effect.fn.Return<void | "retry"> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work or a dev server loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(input.keepIfPending === true)));
              if (
                hasPendingWork ||
                (input.archiveOnly !== true &&
                  (yield* hasListeningAgentServerFor(new Set([input.threadId]))))
              ) {
                return "retry" as const;
              }
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return "retry" as const;
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.providerThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.providerThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedProviderThreadKeyByThread.get(input.threadId),
                    pending.providerThread,
                  );
                  const loadedProviderThreadKeyByThread = new Map(
                    latest.loadedProviderThreadKeyByThread,
                  );
                  if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedProviderThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.andThen(() =>
                  Ref.modify(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) {
                      return [false, current] as const;
                    }
                    const mcpSetupByThread = new Map(latest.mcpSetupByThread);
                    mcpSetupByThread.delete(input.threadId);
                    // Session updates go to every attached thread, so a shared process that kept
                    // its finished threads attached wrote each update once per thread ever run.
                    const detach =
                      latest.supportsMultipleProviderThreads &&
                      !latest.loadedProviderThreadKeyByThread.has(input.threadId) &&
                      ![...latest.idleThreadUnloads.values()].some(
                        (other) => other.threadId === input.threadId,
                      );
                    const attachedThreadIds = new Set(latest.attachedThreadIds);
                    if (detach) attachedThreadIds.delete(input.threadId);
                    if (detach) latest.internetAddressByThread.delete(input.threadId);
                    return [
                      detach,
                      new Map(current).set(key, {
                        ...latest,
                        attachedThreadIds,
                        mcpSetupByThread,
                        ...(detach ? { lastDetachedThreadId: input.threadId } : {}),
                      }),
                    ] as const;
                  }),
                ),
                Effect.flatMap((detached) =>
                  detached
                    ? writeIdleDetachEvent({
                        runtime: entry.runtime,
                        threadId: input.threadId,
                      })
                    : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Native subagent threads hold their own MCP servers until unloaded; outside the
          // lock because each child's owner lock is taken in turn.
          if (outcome === "unloaded" && input.archiveOnly !== true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            const projection = yield* Effect.option(
              projectionStore.getThreadRecords(input.threadId, ["providerThreads"], {
                providerThreadSessionId: input.providerSessionId,
              }),
            );
            if (entry?.supportsMultipleProviderThreads === true && Option.isSome(projection)) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: entry.runtime,
                unloadThread: entry.exposedRuntime.unloadThread,
                providerThreads: projection.value.providerThreads.filter(
                  (providerThread) =>
                    (providerThread.appThreadId ?? input.threadId) !== input.threadId,
                ),
                keepWithPendingWork: true,
                stopBackgroundWork: false,
              });
            }
          }
          if (outcome === "retry") return "retry";
        },
      );

      /** A shared runtime reloads only this idle thread so the others keep their processes. */
      const unloadForMcpSetup = Effect.fn("ProviderSessionManager.unloadForMcpSetup")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThread: OrchestrationV2ProviderThread;
        }) {
          const key = sessionKey(input.providerSessionId);
          const entry = (yield* Ref.get(sessions)).get(key);
          const loadedWith = entry?.mcpSetupByThread.get(input.threadId);
          const unloadThread = entry?.runtime.unloadThread;
          if (
            entry === undefined ||
            !entry.supportsMultipleProviderThreads ||
            unloadThread === undefined ||
            loadedWith === undefined ||
            input.providerThread.nativeThreadRef === null
          ) {
            return;
          }
          const mcpSetup = yield* currentMcpSetup(input.threadId, entry.runtime.instanceId);
          if (typeof mcpSetup !== "string" || mcpSetup === loadedWith) return;
          yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              if (hasBusyTurn(entry, input.providerThread.id)) return;
              // Unloading ends the thread's background work; a failed probe keeps it loaded too.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(input.providerThread, {
                        includeSubagents: true,
                      })
                      .pipe(Effect.catchCause(() => Effect.succeed(true)));
              if (hasPendingWork || (yield* hasListeningAgentServerFor(new Set([input.threadId]))))
                return;
              // Forget the load first so a timed-out unload still resumes natively next turn.
              const unloading = yield* Ref.modify(sessions, (current) => {
                const latest = current.get(key);
                if (
                  latest?.runtime !== entry.runtime ||
                  latest.mcpSetupByThread.get(input.threadId) !== loadedWith ||
                  hasBusyTurn(latest, input.providerThread.id)
                ) {
                  return [false, current] as const;
                }
                const loadedProviderThreadKeyByThread = new Map(
                  latest.loadedProviderThreadKeyByThread,
                );
                loadedProviderThreadKeyByThread.delete(input.threadId);
                return [
                  true,
                  new Map(current).set(key, { ...latest, loadedProviderThreadKeyByThread }),
                ] as const;
              });
              if (!unloading) return;
              yield* unloadThread({ providerThread: input.providerThread }).pipe(
                Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                Effect.tap(() =>
                  Ref.update(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime) return current;
                    const mcpSetupByThread = new Map(latest.mcpSetupByThread);
                    mcpSetupByThread.delete(input.threadId);
                    return new Map(current).set(key, { ...latest, mcpSetupByThread });
                  }),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.links-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    cause,
                  }),
                ),
              );
            }),
          );
        },
      );

      const releaseIfNothingLost = Effect.fn("ProviderSessionManager.releaseIfNothingLost")(
        function* (entry: LiveSessionEntry, detail: string, keepIfOpening = false) {
          if (entry.runtime.canResumeAfterRestart === false || entry.busyTurns.size > 0) {
            return;
          }
          const providerSessionId = entry.runtime.providerSessionId;
          // Any activity during these reads bumps the generation and keeps the runtime.
          const generation = entry.idleGeneration;
          const hasPendingWork =
            entry.runtime.hasPendingBackgroundWork === undefined
              ? false
              : yield* entry.runtime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(true)),
                );
          // Finished work can still owe the agent a wake, which the check above no longer counts.
          const owesWake =
            entry.runtime.releaseOnNetworkChange === undefined
              ? false
              : yield* entry.runtime.releaseOnNetworkChange.pipe(
                  Effect.map((mayRelease) => !mayRelease),
                  Effect.catchCause(() => Effect.succeed(true)),
                );
          if (
            hasPendingWork ||
            owesWake ||
            (yield* hasListeningAgentServerFor(entry.attachedThreadIds))
          )
            return;
          // Checked under the request permit so a runless request mid-persist is not cancelled.
          const hasUnfinishedRecords = Effect.forEach(entry.attachedThreadIds, (threadId) =>
            projectionStore.getThreadRecords(threadId, ["runtimeRequests", "providerThreads"], {
              runtimeRequestStatuses: ["pending"],
            }),
          ).pipe(
            Effect.map((projections) =>
              projections.some(
                (projection) =>
                  projection.runtimeRequests.some(
                    (request) =>
                      request.responseCapability.type === "live" &&
                      request.responseCapability.providerSessionId === providerSessionId,
                  ) ||
                  projection.providerThreads.some(
                    (providerThread) =>
                      providerThread.providerSessionId === providerSessionId &&
                      (providerThread.pendingBackgroundTasks ?? []).length > 0,
                  ),
              ),
            ),
            Effect.orElseSucceed(() => true),
          );
          yield* releaseEntry({
            providerSessionId,
            reason: "idle_timeout",
            detail,
            onlyIfIdleGeneration: generation,
            keepIfOpening,
            keepIf: keepIfOpening
              ? Effect.gen(function* () {
                  const current = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                  return current?.runtime !== entry.runtime || (yield* hasUnfinishedRecords);
                })
              : hasUnfinishedRecords,
          }).pipe(logReleaseFailure(providerSessionId));
        },
      );

      /** A rebuilt provider has new settings, such as its environment, that only a new session reads. */
      const releaseForProviderSettings = Effect.fn(
        "ProviderSessionManager.releaseForProviderSettings",
      )(function* (entry: LiveSessionEntry, openScope: Scope.Scope) {
        const adapter = yield* Effect.option(registry.get(entry.runtime.instanceId));
        // Without an adapter, a rebuild is still running or failed, and a new session cannot open.
        if (Option.isNone(adapter) || adapter.value === entry.openedBy) return;
        if (entry.attachesInProgress > 0 || isOpenedElsewhere(entry, openScope)) return;
        yield* releaseIfNothingLost(
          entry,
          "Provider settings changed; reopening the provider session.",
        );
      });

      /** An exclusive runtime configures MCP at open, so it reopens once nothing would be lost. */
      const releaseForMcpSetup = Effect.fn("ProviderSessionManager.releaseForMcpSetup")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
      ) {
        if (
          entry.supportsMultipleProviderThreads ||
          !entry.attachedThreadIds.has(threadId) ||
          entry.openedWithMcpSetup === undefined
        ) {
          return;
        }
        const mcpSetup = yield* currentMcpSetup(threadId, entry.runtime.instanceId);
        if (typeof mcpSetup !== "string" || mcpSetup === entry.openedWithMcpSetup) {
          return;
        }
        yield* releaseIfNothingLost(
          entry,
          "MCP or skill settings changed; reopening the provider session.",
        );
      });

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: LiveSessionEntry["eventSubscribers"],
          accept?: SessionSubscriber["accept"],
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterV2EventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          const subscriber: SessionSubscriber = {
            queue,
            accept,
            closed: yield* Deferred.make<void>(),
            consuming: false,
          };
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, subscriber);
            return updated;
          });
          const unsubscribe = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
                : Effect.void,
            ),
            // Detached so the consumer's run failure is not ordered behind release cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined ? Effect.void : FiberSet.run(releaseCleanups, cleanup);
              }),
            ),
          );
          const events = Stream.fromQueue(queue).pipe(
            Stream.onStart(
              Effect.sync(() => {
                subscriber.consuming = true;
              }),
            ),
            Stream.mapEffect((signal) =>
              signal.type === "event"
                ? Effect.succeed(signal.event)
                : Effect.failCause(signal.cause),
            ),
            Stream.ensuring(unsubscribe),
          );
          // The stream ends before its last events are stored, so only the consumer's own close counts.
          const close = unsubscribe.pipe(
            Effect.andThen(Deferred.succeed(subscriber.closed, undefined)),
            Effect.asVoid,
          );
          return { events, close } satisfies ProviderAdapter.ProviderAdapterV2EventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
        eventSubscribers: LiveSessionEntry["eventSubscribers"],
        preparingCompactions: LiveSessionEntry["preparingCompactions"],
        readyCompactions: LiveSessionEntry["readyCompactions"],
      ): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const { prepareCompaction: adapterPrepareCompaction, ...undecorated } = runtime;
        const prepareCompaction = BACKGROUND_COMPACTION_AWAITING_EVALS.has(runtime.driver)
          ? undefined
          : adapterPrepareCompaction;
        const applyPreparedCompaction = runtime.applyPreparedCompaction;
        const discardPreparedCompaction = runtime.discardPreparedCompaction;
        const releaseReadyCompaction = (
          prepared: ProviderAdapter.ProviderAdapterV2PreparedCompaction,
        ) =>
          Ref.update(readyCompactions, (ready) => {
            const next = new Set(ready);
            next.delete(prepared.nativeThreadId);
            return next;
          });
        const subscribeEvents = (accept?: SessionSubscriber["accept"]) =>
          makeEventSubscription(eventSubscribers, accept);
        // A start, continuation or compaction keeps the session busy until its turn.terminal.
        const busyTurn = <E>(
          input: Pick<
            ProviderAdapter.ProviderAdapterV2TurnInput,
            "threadId" | "providerThread" | "runOrdinal" | "runId"
          >,
          run: () => Effect.Effect<void, E>,
        ) =>
          observeActivity(
            providerSessionId,
            ensureThreadAttached({
              providerSessionId,
              threadId: input.threadId,
              providerInstanceId: runtime.instanceId,
            }),
          ).pipe(
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                      providerSessionId,
                      cause,
                    }).pipe(Effect.as(true)),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            cause: "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                run,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(
                          providerSessionId,
                          input.providerThread.id,
                          input.runOrdinal,
                          runtime,
                        ),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetProviderThreadLoaded({
                            providerSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
          );
        return {
          ...undecorated,
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents().pipe(
              Effect.map(({ events, close }) => events.pipe(Stream.ensuring(close))),
            ),
          ),
          ensureThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(loadNatively(runtime, input.threadId, runtime.ensureThread(input))),
              Effect.tap(({ loaded: providerThread, mcpSetup }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  runtime,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                  mcpSetup,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                unloadForMcpSetup({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? Effect.succeed({
                      loaded: input.providerThread,
                      mcpSetup: undefined,
                    })
                  : loadNatively(runtime, threadId, runtime.resumeThread(input)),
              ),
              Effect.tap(({ loaded: providerThread, mcpSetup }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  runtime,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  mcpSetup,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            );
          },
          forkThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.targetThreadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                loadNatively(runtime, input.targetThreadId, runtime.forkThread(input)),
              ),
              Effect.tap(({ loaded: providerThread, mcpSetup }) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.targetThreadId,
                  runtime,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                  mcpSetup,
                }),
              ),
              Effect.map(({ loaded }) => loaded),
            ),
          startTurn: (input) =>
            busyTurn(input, () =>
              announceUnsetMcpVariables(input, runtime.instanceId).pipe(
                Effect.andThen(runtime.startTurn(input)),
              ),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input: ProviderAdapter.ProviderAdapterV2ResumeTurnInput) =>
                  busyTurn(input, () => runtime.resumeTurn!(input)),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
                  busyTurn(input, () => runtime.compactThread!(input)),
              }),
          ...(prepareCompaction === undefined
            ? {}
            : {
                prepareCompaction: (input) =>
                  Effect.acquireUseRelease(
                    Ref.update(preparingCompactions, (count) => count + 1),
                    () =>
                      prepareCompaction(input).pipe(
                        // Only an applied or discarded copy says it is done. Pi's extension takes its copy unseen.
                        Effect.tap((prepared) =>
                          prepared === null || applyPreparedCompaction === undefined
                            ? Effect.void
                            : Ref.update(readyCompactions, (ready) =>
                                new Set(ready).add(prepared.nativeThreadId),
                              ),
                        ),
                      ),
                    () => Ref.update(preparingCompactions, (count) => count - 1),
                  ),
              }),
          ...(applyPreparedCompaction === undefined
            ? {}
            : {
                applyPreparedCompaction: (input) =>
                  applyPreparedCompaction(input).pipe(
                    Effect.ensuring(releaseReadyCompaction(input.prepared)),
                  ),
              }),
          ...(discardPreparedCompaction === undefined
            ? {}
            : {
                discardPreparedCompaction: (prepared) =>
                  discardPreparedCompaction(prepared).pipe(
                    Effect.ensuring(releaseReadyCompaction(prepared)),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.steerTurn(input)),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(runtime.respondToRuntimeRequest(input)),
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { readonly type: "provider_session.updated" }
          >,
          replaceByThread?: ReadonlyMap<ThreadId, number>,
        ) {
          const key = sessionKey(entry.runtime.providerSessionId);
          const current = (yield* Ref.get(sessions)).get(key);
          if (current?.runtime !== entry.runtime) return [];
          const replaceProviderSessionSequences = [...current.attachedThreadIds].flatMap((id) => {
            const seq = replaceByThread?.get(id);
            return seq === undefined ? [] : [seq];
          });
          return yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
            onlyIf: Ref.get(sessions).pipe(
              Effect.map((m) => m.get(key)?.runtime === entry.runtime),
            ),
            replaceProviderSessionSequences,
          });
        },
        (effect, entry) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterV2Event) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ providerThread, providerTurnId: item.providerTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  ProviderAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-timed-out", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterV2Event,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterV2Event;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      const makeSessionUpdatePersister = (
        entry: LiveSessionEntry,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        const lock = Semaphore.makeUnsafe(1);
        let lastPersisted = initialPersisted;
        let lastExtensionAt: number | null = null;
        let pendingExtension: Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { readonly type: "provider_session.updated" }
        > | null = null;
        let flushFiber: Fiber.Fiber<void> | null = null;
        const replacedSeqs = new Map<ThreadId, number>();
        const cancel = Effect.suspend(() => {
          const fiber = flushFiber;
          flushFiber = null;
          return fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);
        });
        const commit = Effect.fnUntraced(function* (
          event: NonNullable<typeof pendingExtension>,
          extensionOnly: boolean,
        ) {
          const committed = yield* persistProviderSessionUpdate(entry, event, replacedSeqs);
          if (committed.length === 0) return;
          lastPersisted = event.providerSession;
          for (const stored of committed) {
            if (extensionOnly) replacedSeqs.set(stored.event.threadId, stored.sequence);
            else replacedSeqs.delete(stored.event.threadId);
          }
          if (extensionOnly) lastExtensionAt = yield* Clock.currentTimeMillis;
        });
        const flush = lock.withPermit(
          Effect.gen(function* () {
            flushFiber = null;
            const next = pendingExtension;
            pendingExtension = null;
            if (
              next &&
              !NodeUtil.isDeepStrictEqual(
                lastPersisted.extensionStatuses ?? [],
                next.providerSession.extensionStatuses ?? [],
              )
            )
              yield* commit(next, true);
          }),
        );
        const persist = (event: NonNullable<typeof pendingExtension>) =>
          lock.withPermit(
            Effect.gen(function* () {
              const extensionOnly = sameSessionExceptExtensionStatuses(
                lastPersisted,
                event.providerSession,
              );
              if (
                extensionOnly &&
                NodeUtil.isDeepStrictEqual(
                  lastPersisted.extensionStatuses ?? [],
                  event.providerSession.extensionStatuses ?? [],
                )
              ) {
                pendingExtension = null;
                return yield* cancel;
              }
              const nowMs = extensionOnly ? yield* Clock.currentTimeMillis : 0;
              const remaining =
                !extensionOnly || lastExtensionAt === null
                  ? 0
                  : EXTENSION_STATUS_PERSIST_INTERVAL_MS - (nowMs - lastExtensionAt);
              if (remaining <= 0) {
                pendingExtension = null;
                yield* cancel;
                return yield* commit(event, extensionOnly);
              }
              pendingExtension = event;
              if (flushFiber === null) {
                flushFiber = yield* Effect.sleep(Duration.millis(remaining)).pipe(
                  Effect.andThen(flush),
                  Effect.forkIn(layerScope),
                );
              }
            }),
          );
        return { persist, cancel };
      };

      // Only once pinned, so frequent output of a running turn never restarts timers.
      const refreshPinnedIdle = (entry: LiveSessionEntry) =>
        Ref.get(sessions).pipe(
          Effect.flatMap((current) => {
            const { providerSessionId } = entry.runtime;
            const latest = current.get(sessionKey(providerSessionId));
            return latest?.runtime !== entry.runtime || latest.pinnedSinceMs === null
              ? Effect.void
              : observeActivity(
                  providerSessionId,
                  touchActivity(providerSessionId, { providerActivity: true }),
                );
          }),
        );

      const startEventPump = (
        entry: LiveSessionEntry,
        sessionClosed: Deferred.Deferred<void>,
        initialPersisted: OrchestrationV2ProviderSession,
      ) => {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        const sessionUpdates = makeSessionUpdatePersister(entry, initialPersisted);
        return entry.runtime.events.pipe(
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return refreshPinnedIdle(entry).pipe(
                Effect.andThen(commandOutput.append(nativeEvent)),
                Effect.andThen(noteUnsavedOutput(entry, nativeEvent)),
              );
            }
            // A query process can exit under a live session, after the run's last event.
            if (nativeEvent.type === "background_work.lost") {
              return writeReleasedWorkNote({
                threadId: nativeEvent.threadId,
                providerSessionId: entry.runtime.providerSessionId,
                providerThreadId: nativeEvent.providerThreadId,
                lostTasks: nativeEvent.tasks,
                lostItems: [],
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: entry.runtime.driver,
                      providerSessionId: entry.runtime.providerSessionId,
                      raisedByT3: true,
                      cause,
                    }),
                ),
              );
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = tracked.event;
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput
                    .finish({ threadId: event.turnItem.threadId, itemId: event.turnItem.id })
                    .pipe(
                      Effect.andThen(
                        Effect.sync(() => entry.unsavedOutput.commands.delete(event.turnItem.id)),
                      ),
                    )
                : Effect.void;
            // Metadata can change, and an extension can post a notice, while idle without extending
            // the runtime's lifetime.
            const passive =
              event.type === "provider_session.updated"
                ? event.providerSession.status === lastSessionStatus
                : event.type === "turn_item.updated" &&
                  event.sessionScoped === true &&
                  event.turnItem.type === "system_notice";
            if (event.type === "provider_session.updated") {
              lastSessionStatus = event.providerSession.status;
              if (lastSessionStatus === "stopped") stoppedByProvider = true;
            }
            return observeActivity(
              entry.runtime.providerSessionId,
              event.type === "turn.terminal"
                ? markIdle(
                    entry.runtime.providerSessionId,
                    event.providerThreadId,
                    event.runOrdinal,
                    entry.runtime,
                  )
                : passive
                  ? Effect.void
                  : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
            ).pipe(
              Effect.andThen(armRetryStall),
              Effect.andThen(
                event.type === "provider_session.updated"
                  ? sessionUpdates.persist(event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.status === "error"
                  ) {
                    const threadId = event.providerThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.providerSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedProviderThreadKeyByThread = new Map(
                        latest.loadedProviderThreadKeyByThread,
                      );
                      loadedProviderThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedProviderThreadKeyByThread,
                      });
                    });
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "provider_thread.updated" ||
                          event.type === "subagent.updated" ||
                          (event.type === "turn_item.updated" && event.sessionScoped === true)) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* providerEventIngestor
                        .ingestNormalized({
                          providerSessionId: entry.runtime.providerSessionId,
                          providerInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                providerSessionId: entry.runtime.providerSessionId,
                                raisedByT3: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                    yield* releaseLiveOutput;
                    return;
                  }
                  yield* publishToSubscribers(entry.eventSubscribers, event);
                  yield* releaseLiveOutput;
                }),
              ),
            );
          }),
          Effect.ensuring(sessionUpdates.cancel),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // The instance stopped this session's process, so nothing it still counts as work can end.
      const releaseWhenRetired = Effect.fn("ProviderSessionManager.releaseWhenRetired")(function* (
        entry: LiveSessionEntry,
        retired: Effect.Effect<void>,
        sessionClosed: Deferred.Deferred<void>,
      ) {
        const providerSessionId = entry.runtime.providerSessionId;
        const key = sessionKey(providerSessionId);
        yield* Effect.raceFirst(
          retired.pipe(Effect.as(true)),
          Deferred.await(sessionClosed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((isRetired) =>
            !isRetired || shutdownSignal.received
              ? Effect.void
              : releaseEntry({
                  providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${entry.runtime.instanceId} was reconfigured.`,
                  // A replacement opened under the same id belongs to the new instance.
                  keepIf: Ref.get(sessions).pipe(
                    Effect.map((current) => current.get(key)?.runtime !== entry.runtime),
                  ),
                }).pipe(logReleaseFailure(providerSessionId)),
          ),
          Effect.forkIn(layerScope),
        );
      });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        shuttingDown = true;
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      return ProviderSessionManagerV2.of({
        shutdown,
        open: (input) =>
          sessionOpen.withLock(
            input.providerSessionId,
            Effect.gen(function* () {
              const openScope = yield* Effect.scope;
              const key = sessionKey(input.providerSessionId);
              const holdOpen = (entry: LiveSessionEntry, reuse = false) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    // An update may have removed the entry while its attachment was being prepared.
                    const current = reuse ? Ref.getUnsafe(sessions).get(key) : entry;
                    if (current?.runtime !== entry.runtime) return undefined;
                    current.openScopes.add(openScope);
                    return current;
                  }),
                  (held) => Effect.sync(() => held?.openScopes.delete(openScope)),
                );
              const cwd = input.runtimePolicy.cwd;
              if (cwd !== null) {
                const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                  Effect.map((stat) => stat.type === "Directory"),
                  // "Check again" skips probing UNC paths, so their transient errors still go to the provider.
                  Effect.catch((error) =>
                    Effect.succeed(
                      isNetworkPath(cwd)
                        ? error.reason._tag !== "NotFound"
                        : !isUnreachableFolder(error),
                    ),
                  ),
                );
                if (!workspaceIsDirectory) {
                  return yield* new ProviderWorkspaceMissingError({
                    threadId: input.threadId,
                    cwd,
                  });
                }
              }
              const live = (yield* Ref.get(sessions)).get(key);
              if (live !== undefined) yield* releaseForMcpSetup(live, input.threadId);
              let existing = (yield* Ref.get(sessions)).get(key);
              if (existing !== undefined) {
                yield* releaseForProviderSettings(existing, openScope);
                existing = (yield* Ref.get(sessions)).get(key);
              }
              if (existing?.runtime.programReplaced && (yield* existing.runtime.programReplaced)) {
                // Read again: a turn or activity can have changed the entry during the file check.
                const latest = (yield* Ref.get(sessions)).get(key);
                if (latest !== undefined && !isOpenedElsewhere(latest, openScope)) {
                  yield* releaseIfStillIdle({
                    providerSessionId: input.providerSessionId,
                    generation: latest.idleGeneration,
                    keepIfPending: true,
                  });
                }
                existing = (yield* Ref.get(sessions)).get(key);
              }
              if (existing?.runtime.releaseOnNetworkChange) {
                const now = yield* internetAddress;
                const last = existing.internetAddressByThread.get(input.threadId) ?? now;
                const dead = now && last !== now && !(yield* areOnNetworkCards(last, now));
                if (dead && (yield* existing.runtime.releaseOnNetworkChange)) {
                  yield* dropIdleConnection(input.providerSessionId, input.threadId, openScope);
                  existing = (yield* Ref.get(sessions)).get(key);
                }
                // A session that is kept waits this once, then has a new connection.
                existing?.internetAddressByThread.set(input.threadId, dead ? now : last);
              }
              // An exclusive runtime can capture its launch directory for later native restarts.
              // Shared sessions may legitimately serve threads in different directories.
              if (
                existing !== undefined &&
                !existing.supportsMultipleProviderThreads &&
                existing.attachedThreadIds.has(input.threadId) &&
                existing.openedCwd !== cwd
              ) {
                // Pins such as a listening dev server must not keep a new turn in a stale directory.
                yield* releaseEntry({
                  providerSessionId: input.providerSessionId,
                  reason: "manual_shutdown",
                  detail: "The thread's working directory changed.",
                  keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: 0 },
                });
                existing = (yield* Ref.get(sessions)).get(key);
                if (existing !== undefined) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause:
                      "The session is still busy in the previous working directory. Retry when the turn finishes.",
                  });
                }
              }
              // A mode change detaches such a session, unless it opened too late to be recorded.
              if (
                existing !== undefined &&
                !existing.supportsMultipleProviderThreads &&
                existing.attachedThreadIds.has(input.threadId) &&
                !existing.runtime.providerSession.capabilities.sessions
                  .supportsRuntimeModeSwitchInSession &&
                existing.openedRuntimeMode !== input.runtimePolicy.runtimeMode
              ) {
                yield* releaseEntry({
                  providerSessionId: input.providerSessionId,
                  reason: "manual_shutdown",
                  detail: "The thread's runtime mode changed.",
                  keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: 0 },
                  // A failed probe cannot confirm that the work ended.
                  keepIf: (existing.runtime.hasPendingBackgroundWork ?? Effect.succeed(false)).pipe(
                    Effect.catchCause(() => Effect.succeed(true)),
                  ),
                });
                existing = (yield* Ref.get(sessions)).get(key);
                if (existing !== undefined) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause:
                      "The session is still running work in the previous runtime mode. Wait for it to finish, or press Stop, then try again.",
                  });
                }
              }
              if (existing !== undefined) {
                const attached = existing.attachedThreadIds.has(input.threadId);
                if (!attached && !existing.supportsMultipleProviderThreads) {
                  return yield* new ProviderSessionOpenError({
                    instanceId: input.modelSelection.instanceId,
                    providerSessionId: input.providerSessionId,
                    cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                  });
                }
                if (!attached) yield* agentScope.clear(input.threadId);
                yield* ensureThreadAttached({
                  providerSessionId: input.providerSessionId,
                  threadId: input.threadId,
                  providerInstanceId: existing.runtime.instanceId,
                });
                yield* touchActivity(input.providerSessionId);
                const held = yield* holdOpen(existing, true);
                if (held !== undefined) return held.exposedRuntime;
                // Released before the attach could hold it: open a fresh session instead.
              }

              const adapter = yield* registry.get(input.modelSelection.instanceId).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause,
                    }),
                ),
              );
              const mcpSetup = yield* readMcpSetup(input.threadId, input.modelSelection.instanceId);
              const prepared = yield* prepareMcpSession(
                input.threadId,
                input.modelSelection.instanceId,
                "open",
              );
              const mcpCredentialId = prepared.mcpCredentialId;
              let reservationDropped = mcpCredentialId === undefined;
              const dropReservation = Effect.sync(() => {
                if (!reservationDropped && mcpCredentialId !== undefined) {
                  reservationDropped = true;
                  dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                }
              });
              // Interruptible only while a cleanup is attached: deleting the thread interrupts this open,
              // and a runtime no one has recorded yet would keep running.
              const trackInstallation = tracksInstallation(adapter.driver);
              const { runtime, entry, exposedRuntime, sessionClosed, attachedSession } =
                yield* Effect.uninterruptibleMask((restore) =>
                  Effect.gen(function* () {
                    const sessionScope = yield* Scope.fork(sessionScopes);
                    // Keep port discovery scanning while any provider session is open, including ACP/Muse.
                    if (Option.isSome(portDiscovery)) {
                      const releaseAgent = portDiscovery.value.trackAgent();
                      yield* Scope.addFinalizer(sessionScope, Effect.sync(releaseAgent));
                    }
                    // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
                    const sessionClosed = yield* Deferred.make<void>();
                    yield* Scope.addFinalizer(
                      sessionScope,
                      Deferred.done(sessionClosed, Exit.void),
                    );
                    const openedWithMcpSetup = yield* withSignIns(
                      input.threadId,
                      mcpSetup,
                      "routed",
                    );
                    yield* agentScope.clear(input.threadId);
                    const viewedIdlePolicy = adapter.viewedIdlePolicy?.();
                    const openAdapter = adapter.openSession({
                      threadId: input.threadId,
                      providerSessionId: input.providerSessionId,
                      modelSelection: input.modelSelection,
                      runtimePolicy: input.runtimePolicy,
                      promptSuggestions: promptSuggestionsEnabled,
                      serverStopping: () => shuttingDown || shutdownSignal.received,
                      backgroundCompaction: BACKGROUND_COMPACTION_AWAITING_EVALS.has(adapter.driver)
                        ? Effect.succeed(false)
                        : backgroundCompactionEnabled,
                      ...(input.resumeFromSession === undefined
                        ? {}
                        : { resumeFromSession: input.resumeFromSession }),
                      ...(input.initialNativeThreadId === undefined
                        ? {}
                        : { initialNativeThreadId: input.initialNativeThreadId }),
                      ...(input.requireExistingSession === true
                        ? { requireExistingSession: true }
                        : {}),
                      ...(input.initialProviderItemIdentityVersion === undefined
                        ? {}
                        : {
                            initialProviderItemIdentityVersion:
                              input.initialProviderItemIdentityVersion,
                          }),
                    });
                    // Track from inside the gate until after the adapter's process finalizers.
                    const openWithInstallation = trackInstallation
                      ? Effect.acquireRelease(
                          Effect.sync(() =>
                            windowsAntigravityScopes.set(
                              sessionScope,
                              input.modelSelection.instanceId,
                            ),
                          ),
                          () => Effect.sync(() => windowsAntigravityScopes.delete(sessionScope)),
                        ).pipe(Effect.andThen(openAdapter))
                      : openAdapter;
                    const runtime = yield* restore(
                      installationGate.execute(
                        input.modelSelection.instanceId,
                        openWithInstallation,
                      ),
                    ).pipe(
                      Effect.provideService(Scope.Scope, sessionScope),
                      // Bound scope close after cleanup; a wedged finalizer must not hold the open lock or interrupter.
                      Effect.onError(() =>
                        dropReservation.pipe(
                          Effect.andThen(
                            prepared.issued
                              ? clearMcpSession(input.threadId, mcpCredentialId)
                              : Effect.void,
                          ),
                          Effect.ensuring(
                            closeScopeWithin(sessionScope, {
                              providerSessionId: input.providerSessionId,
                              reason: "open_failed",
                            }),
                          ),
                        ),
                      ),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                    );
                    const eventSubscribers = yield* Ref.make<
                      ReadonlyMap<number, SessionSubscriber>
                    >(new Map());
                    const preparingCompactions = yield* Ref.make(0);
                    const readyCompactions = yield* Ref.make<ReadonlySet<string>>(new Set());
                    const exposedRuntime = decorateRuntime(
                      runtime,
                      eventSubscribers,
                      preparingCompactions,
                      readyCompactions,
                    );
                    const shared =
                      runtime.providerSession.capabilities.sessions
                        .supportsMultipleProviderThreadsPerSession;
                    const entry: LiveSessionEntry = {
                      openedCwd: cwd,
                      openedRuntimeMode: input.runtimePolicy.runtimeMode,
                      attachedThreadIds: new Set([input.threadId]),
                      loadedProviderThreadKeyByThread: new Map(),
                      openedWithMcpSetup,
                      mcpSetupByThread: new Map(),
                      mcpCredentialIdByThread:
                        mcpCredentialId === undefined
                          ? new Map()
                          : new Map([[input.threadId, mcpCredentialId]]),
                      supportsMultipleProviderThreads: shared,
                      viewedIdlePolicy,
                      openedBy: adapter,
                      runtime,
                      exposedRuntime,
                      eventSubscribers,
                      preparingCompactions,
                      readyCompactions,
                      requestEventPermit: yield* Semaphore.make(1),
                      unsavedOutput: { commands: new Map(), saveScheduled: false },
                      scope: sessionScope,
                      openGeneration: yield* Ref.updateAndGet(openGenerations, (last) => last + 1),
                      idleGeneration: 0,
                      attachesInProgress: 0,
                      busyTurns: new Set(),
                      idleFiber: null,
                      pinnedSinceMs: null,
                      idleThreadUnloads: new Map(),
                      openScopes: new Set(),
                      internetAddressByThread: new Map(),
                    };
                    if (trackInstallation) yield* holdOpen(entry);
                    // Publish the entry and its generation in one step, so an interruption cannot leave a
                    // live replacement whose release still looks stale.
                    yield* Ref.update(sessions, (current) => {
                      const updated = new Map(current);
                      updated.set(key, entry);
                      latestOpenGeneration.set(key, entry.openGeneration);
                      return updated;
                    });
                    yield* dropReservation;
                    // Deletion plans and commits under this lock: it either sees this attachment and
                    // detaches it, or committed first and this open must not outlive the thread.
                    const attachedSession = yield* restore(
                      withActivityError(
                        input.providerSessionId,
                        threadCommands.withLock(
                          input.threadId,
                          Effect.gen(function* () {
                            const thread = yield* projectionStore.findThread(input.threadId);
                            if (thread !== null && thread.deletedAt !== null) {
                              return yield* new ProviderSessionOpenError({
                                instanceId: runtime.instanceId,
                                providerSessionId: input.providerSessionId,
                                cause: `Thread ${input.threadId} was deleted while its session opened.`,
                              });
                            }
                            const snapshot = runtime.providerSession;
                            yield* writeProviderSessionEvents({
                              runtime,
                              threadIds: [input.threadId],
                              type: "provider-session.attached",
                              payload: snapshot,
                            });
                            return snapshot;
                          }),
                        ),
                      ),
                    ).pipe(
                      // Release on interruption too; no event pump or idle timer exists to clean up yet.
                      Effect.onError((cause) =>
                        releaseEntry(
                          Cause.hasInterruptsOnly(cause)
                            ? {
                                providerSessionId: input.providerSessionId,
                                reason: "manual_shutdown",
                                detail: "The provider session start was interrupted.",
                              }
                            : {
                                providerSessionId: input.providerSessionId,
                                reason: "runtime_error",
                                detail: "Failed to persist the provider-session attachment.",
                              },
                        ).pipe(logReleaseFailure(input.providerSessionId)),
                      ),
                    );
                    return { runtime, entry, exposedRuntime, sessionClosed, attachedSession };
                  }),
                );
              yield* startEventPump(entry, sessionClosed, attachedSession);
              if (adapter.retired !== undefined) {
                yield* releaseWhenRetired(entry, adapter.retired, sessionClosed);
              }
              yield* scheduleIdleRelease(input.providerSessionId);
              if (!trackInstallation) yield* holdOpen(entry);
              if (runtime.releaseOnNetworkChange)
                entry.internetAddressByThread.set(input.threadId, yield* internetAddress);
              return exposedRuntime;
            }),
          ),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId, options) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterV2SessionRuntime>();
            }
            if (options?.touchActivity !== false) yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
          ),
        closeInstance: Effect.fn("ProviderSessionManager.closeInstance")(
          function* (instanceId) {
            const active = [...(yield* Ref.get(sessions)).values()].filter(
              (entry) => entry.runtime.instanceId === instanceId,
            );
            const outcomes = yield* Effect.forEach(
              active,
              (entry) =>
                releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  detail: `Provider instance ${instanceId} logged out.`,
                }).pipe(Effect.exit),
              { concurrency: "unbounded" },
            );
            const failure = outcomes.find(Exit.isFailure);
            if (failure !== undefined && Exit.isFailure(failure)) {
              return yield* Effect.failCause(failure.cause);
            }
          },
          (effect, instanceId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionCloseError({
                    providerSessionId: ProviderSessionId.make(
                      `provider-session:provider-instance:${instanceId}`,
                    ),
                    cause,
                  }),
              ),
            ),
        ),
        releaseIdleInstances: Effect.fn("ProviderSessionManager.releaseIdleInstances")(
          function* (instanceIds) {
            const ofInstances = (current: ReadonlyMap<string, LiveSessionEntry>) =>
              [...current.values()].filter((entry) =>
                instanceIds.includes(entry.runtime.instanceId),
              );
            yield* Effect.forEach(
              ofInstances(yield* Ref.get(sessions)),
              (entry) =>
                releaseIfNothingLost(
                  entry,
                  "Released before a provider installation update.",
                  windowsAntigravityScopes.has(entry.scope),
                ),
              { concurrency: "unbounded", discard: true },
            );
            const remaining = new Set(
              ofInstances(yield* Ref.get(sessions)).map((entry) => entry.scope),
            );
            for (const [scope, instanceId] of windowsAntigravityScopes) {
              if (instanceIds.includes(instanceId)) remaining.add(scope);
            }
            return remaining.size;
          },
        ),
        release: releaseEntry,
        holdForTurnStart: Effect.fn("ProviderSessionManager.holdForTurnStart")(function* <A, E, R>(
          input: {
            readonly providerSessionId: ProviderSessionId;
            readonly providerThreadId: ProviderThreadId;
            readonly runOrdinal: number;
          },
          effect: Effect.Effect<A, E, R>,
        ): Effect.fn.Return<A, E, R> {
          return yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry === undefined) return null;
              const marked = yield* markBusy(
                input.providerSessionId,
                busyTurnKey(input.providerThreadId, input.runOrdinal),
                entry.runtime,
              );
              return marked ? entry.runtime : null;
            }).pipe(Effect.orElseSucceed(() => null)),
            () => effect,
            (runtime) =>
              runtime !== null
                ? markIdle(
                    input.providerSessionId,
                    input.providerThreadId,
                    input.runOrdinal,
                    runtime,
                  ).pipe(Effect.ignore)
                : Effect.void,
          );
        }),
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const key = sessionKey(input.providerSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
            ...(input.retireProcess === undefined ? {} : { retireProcess: input.retireProcess }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"], {
                    runStatuses: WORKING_RUN_STATUSES,
                  }),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.length > 0 || (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(
                  input.threadId,
                  ["providerThreads", "providerTurns"],
                  {
                    runningProviderTurnsOnly: true,
                    providerThreadSessionId: input.providerSessionId,
                  },
                ),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads.map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                const deleted = projection.value.thread.deletedAt !== null;
                if (deleted) {
                  const { runtime } = currentEntry;
                  for (const providerThread of detachedProviderThreads) {
                    if (
                      providerThread.appThreadId !== input.threadId ||
                      activeTurns.some((turn) => turn.providerThreadId === providerThread.id)
                    ) {
                      continue;
                    }
                    // The deletion already ended the running turn that the read above looks for.
                    const ended = yield* Effect.option(
                      projectionStore.getThreadRecords(input.threadId, ["providerTurns"], {
                        providerTurnThreadIds: [providerThread.id],
                        latestProviderTurnOnly: true,
                      }),
                    );
                    const turn = Option.getOrUndefined(ended)?.providerTurns[0];
                    if (turn === undefined) continue;
                    // A turn that ended before the deletion only needs stopping for the background
                    // work it left.
                    if (
                      turn.status !== "cancelled" &&
                      !(yield* (
                        runtime.hasPendingBackgroundWorkForThread?.(providerThread) ??
                        runtime.hasPendingBackgroundWork ??
                        Effect.succeed(false)
                      ))
                    ) {
                      continue;
                    }
                    // Another thread can have imported this native thread since, so check last.
                    const importedElsewhere = [
                      ...((yield* Ref.get(sessions)).get(key)?.loadedProviderThreadKeyByThread ??
                        []),
                    ].some(
                      ([threadId, loadKey]) =>
                        threadId !== input.threadId && isLoadKeyFor(loadKey, providerThread),
                    );
                    if (!importedElsewhere) activeTurns.push(turn);
                  }
                }
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                        ...(deleted ? { requestRuntimeRestart: true } : {}),
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const handoff = input.handoffProviderThread;
            // Keep the source attached until it confirms release so a retry can still find it.
            if (handoff?.nativeThreadRef != null) {
              yield* threadAttachment.withLock(
                threadAttachmentKey(input),
                Effect.gen(function* () {
                  const entry = (yield* Ref.get(sessions)).get(key);
                  if (!entry?.supportsMultipleProviderThreads) return;
                  const unloadThread = entry.exposedRuntime.unloadThread;
                  if (unloadThread !== undefined) {
                    yield* unloadThread({ providerThread: handoff, awaitClosed: true }).pipe(
                      Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                    );
                  }
                }),
              );
            }
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly mcpCredentialId: string | undefined;
                    readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              entry.internetAddressByThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const mcpSetupByThread = new Map(entry.mcpSetupByThread);
              mcpSetupByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
              for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
                if (pending.threadId !== input.threadId) continue;
                idleThreadUnloads.delete(providerThreadId);
                if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
              }
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                lastDetachedThreadId: input.threadId,
                loadedProviderThreadKeyByThread,
                mcpSetupByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              return [
                Option.some({
                  entry: updatedEntry,
                  mcpCredentialId: entry.mcpCredentialIdByThread.get(input.threadId),
                  idleUnloadFibers,
                }),
                updated,
              ] as const;
            }).pipe(
              // A shared provider keeps the credential, not the way to the user's upstreams: the
              // route ends with the attachment, in one step, since a retry finds none to end it for.
              Effect.tap((result) =>
                revokeGatewayCredential(Option.getOrUndefined(result)?.mcpCredentialId),
              ),
              Effect.uninterruptible,
            );
            if (Option.isSome(detachResult)) {
              yield* Effect.forEach(detachResult.value.idleUnloadFibers, cancelIdleFiber, {
                discard: true,
              });
            }
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            }
            if (Option.isNone(detachResult)) {
              return;
            }
            const detached = detachResult.value.entry;
            if (
              detached.attachedThreadIds.size === 0 &&
              !detached.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                ...(input.reportStoppedWork === undefined
                  ? {}
                  : { reportStoppedWork: input.reportStoppedWork }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            if (detached.supportsMultipleProviderThreads) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: detached.runtime,
                unloadThread: detached.exposedRuntime.unloadThread,
                providerThreads: detachedProviderThreads.filter(
                  (providerThread) => providerThread.id !== handoff?.id,
                ),
                keepWithPendingWork: handoff !== undefined,
                stopBackgroundWork: input.stopBackgroundWork === true,
              });
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      } satisfies ProviderSessionManagerV2Shape);
    }),
  );

export const layer = layerWithOptions();
