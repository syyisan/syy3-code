import { graphemePrefix } from "@t3tools/shared/graphemes";
import {
  CommandId,
  MessageId,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type OrchestrationV2Run,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  type RunId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type OrchestrationV2ProviderFailure,
  type ProviderInstanceId,
  type ScheduledTaskCancelUsageLimitRetryInput,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  OrchestrationV2ThreadReference,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { usageLimitRetryClaimExists } from "../orchestration-v2/usageLimitRetryOwnership.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { shouldExcludeTerminalEnvKey } from "../terminal/Manager.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParkedFiber } from "../serverActivation.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitContinuationChain,
  usageLimitRecoveryResetAt,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { MAX_OVERDUE_ARM_MS } from "../orchestration-v2/usageLimitRecovery.ts";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  makeSlotCorrections,
  nextScheduledRunAt,
  rezonedFixedTimeSlot,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import {
  ScheduledTaskUsageLimitWindows,
  exhaustedWindowsResetMs,
  futureResetMs,
  planUsageLimitRetry,
} from "./usageLimitRetry.ts";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const SCHEDULED_MESSAGE_PREFIX = "scheduled-task-message:";
// A scheduled send's command and message share one fire key.
const scheduledMessageCommandId = (messageId: MessageId) =>
  `scheduled-task:${messageId.slice(SCHEDULED_MESSAGE_PREFIX.length)}`;
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const GATE_TIMEOUT = "60 seconds";
// What a shell exits with when it cannot run the command (126) or find it (127, cmd.exe 9009).
const POSIX_SHELL_START_FAILURES: ReadonlySet<number> = new Set([126, 127]);
const WINDOWS_SHELL_START_FAILURES: ReadonlySet<number> = new Set([126, 127, 9009]);
/**
 * `cmd /c` exits with 1 for a command it cannot find, as a script that says no does; only
 * ERRORLEVEL holds 9009. This asks for it without changing whether the script passes. A line that
 * combines commands runs as written: there ERRORLEVEL can be from another command than the last.
 */
export const windowsGateScript = (script: string) => {
  const unquoted = script.replace(/"[^"]*"/g, "");
  return /["&|()^\r\n]/.test(unquoted)
    ? script
    : `${script} && exit /b 0 & (if not errorlevel 1 if errorlevel 0 exit /b 1) & exit /b`;
};
/** What a gate script sees: the server's environment without what a terminal also leaves out. */
const gateScriptEnv = (inherited: NodeJS.ProcessEnv, platform: NodeJS.Platform) => ({
  ...stripAppImageRuntimeEnv(inherited),
  ...VcsProcess.unsetInheritedRepositoryEnv(inherited, platform),
  ...Object.fromEntries(
    Object.keys(inherited)
      .filter(shouldExcludeTerminalEnvKey)
      .map((name) => [name, undefined]),
  ),
});
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  graphemePrefix(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT);
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

// The postponed run a start consumed, and where its retry was sent (null when unknown).
interface LimitHandBack {
  readonly consumed: { readonly thread_id: string; readonly run_id: string };
  readonly threadId: ThreadId | null;
  readonly messageId: MessageId;
}

/** A crash-left run whose send was never accepted, as markRunning saved it. */
interface OccurrenceReplay {
  readonly startedAtIso: string;
  readonly trigger: "scheduled" | "manual";
  readonly threadId: ThreadId;
  readonly claim: LimitHandBack["consumed"] | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

class TaskChangedWhileStarting extends Schema.TaggedError<TaskChangedWhileStarting>()(
  "TaskChangedWhileStarting",
  {},
) {}
const isTaskChangedWhileStarting = Schema.is(TaskChangedWhileStarting);

// What a run is decided from. An edit to any of them after the run read the task changes the run.
const RUN_SETTINGS = [
  "title",
  "prompt",
  "enabled",
  "schedule_json",
  "project_id",
  "thread_id",
  "thread_mode",
  "send_mode",
  "workspace_strategy_json",
  "model_selection_json",
  "runtime_mode",
  "interaction_mode",
  "gate_script",
  "creation_source",
  "created_at",
  "next_run_at",
] as const satisfies ReadonlyArray<keyof ScheduledTaskRow>;

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeCreatedFromJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ThreadReference),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_from_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly usage_limit_message: string | null;
  readonly usage_limit_attempts: number;
  readonly usage_limit_thread_id: string | null;
  readonly usage_limit_run_id: string | null;
  readonly gate_script: string | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    /** `guard` sees the task this save replaces, inside the save; answering false refuses it. */
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      guard?: (current: ScheduledTask | null) => boolean,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /**
     * Deletes only tasks that still target this thread, including their webhook deliveries, and
     * ends the unfinished run of a task that opened it.
     */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** Gives up a run postponed by a usage limit: it is recorded as failed and the schedule resumes. */
    readonly cancelUsageLimitRetry: (
      input: ScheduledTaskCancelUsageLimitRetryInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

/** Whether a save sets a new gate script. Keeping the stored one or removing it is not setting one. */
export const setsGateScript = (
  current: ScheduledTask | null,
  input: Pick<ScheduledTaskUpsertInput, "gateScript">,
): boolean => input.gateScript != null && input.gateScript !== current?.gateScript;

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

// Edits a run starting at the same moment re-reads for, before it gives up.
const START_RETRIES = 3;
const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const PREPARATION_RETRY_MIN_MS = 60 * 1_000;
const PREPARATION_RETRY_MAX_MS = 60 * 60 * 1_000;
const PREPARATION_RETRY_WINDOW_MS = RUN_OUTCOME_WAIT_MS;
const MISSED_RUN_ERROR = "Missed a scheduled run because the server was not running at that time.";
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

/**
 * The next run a crash-left running row resumes with. markRunning saves it before the send, so it
 * is always after the start; a row from before that still holds the due time it ran, which is
 * counted forward from the start, never from now.
 */
function savedNextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt" | "nextRunAt">,
  now: DateTime.Zoned,
): string | null {
  if (!task.enabled) return null;
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAfterRun(task, now);
  if (task.nextRunAt === null) return null;
  const stored = DateTime.make(task.nextRunAt);
  return Option.isSome(stored) &&
    DateTime.toEpochMillis(stored.value) > DateTime.toEpochMillis(startedAt.value)
    ? task.nextRunAt
    : nextRunAfterRun(task, DateTime.setZone(startedAt.value, now.zone));
}

/** Where a missed fixed-time slot moves on to: a later slot still on time, else the next one. */
function missedNext(task: Pick<ScheduledTask, "enabled" | "schedule">, now: DateTime.DateTime) {
  if (!task.enabled) return null;
  const slot = currentFixedTimeSlot(task.schedule, now);
  return slot === null ? nextRunAt(task, now) : iso(slot);
}

/** Whether a stored time is later than `than`; no time or an unparseable one is not. */
function isAfter(stored: string | null, than: DateTime.DateTime): boolean {
  const parsed = stored === null ? Option.none() : DateTime.make(stored);
  return (
    Option.isSome(parsed) && DateTime.toEpochMillis(parsed.value) > DateTime.toEpochMillis(than)
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      ...(row.created_from_json === null
        ? {}
        : { createdFrom: yield* decodeCreatedFromJson(row.created_from_json) }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null || row.last_run_status !== "succeeded"
        ? {}
        : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
      // next_run_at is the retry time while the message marks a postponed run.
      ...(row.usage_limit_message === null || row.next_run_at === null
        ? {}
        : {
            usageLimitDeferral: {
              retryAt: row.next_run_at,
              attempt: row.usage_limit_attempts,
              message: row.usage_limit_message,
            },
          }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<ScheduledTaskId>();
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const serverSettings = yield* ServerSettingsService;
    const usageLimitWindows = yield* ScheduledTaskUsageLimitWindows;
    const fullAccessOff = managedRuntimeModeDenial(managedPolicy.summary, "full-access");
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        webhook_token,
        webhook_secret,
        usage_limit_message,
        usage_limit_attempts,
        usage_limit_thread_id,
        usage_limit_run_id,
        gate_script
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_from_json,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        webhook_token,
        webhook_secret,
        usage_limit_message,
        usage_limit_attempts,
        usage_limit_thread_id,
        usage_limit_run_id,
        gate_script
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTaskAndRow = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      origin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const task = withPolicy(
        yield* decodeRow(row, origin === undefined ? yield* readWebhookOrigin : origin),
      );
      return { task, row };
    });

    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin | null) =>
      findTaskAndRow(id, origin).pipe(Effect.map((found) => found?.task ?? null));

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const usedOnce = sql`json_extract(scheduled_tasks.schedule_json, '$.type') = 'once'
      AND julianday(scheduled_tasks.last_run_at)
        >= julianday(json_extract(scheduled_tasks.schedule_json, '$.runAt'))`;
    // A used one-time task has a next run only while the run that holds its prompt waits to
    // prepare its workspace again. Whatever ends that wait must clear the slot with it:
    // left behind, it would send the prompt a second time as an ordinary launch.
    const awaitsPreparationRetry = sql`(scheduled_tasks.next_run_at IS NOT NULL
      AND scheduled_tasks.pending_outcome_message_id IS NOT NULL
      AND scheduled_tasks.last_run_status = 'failed' AND ${usedOnce})`;

    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
    ) => {
      // A finishing run may have moved next_run_at during this save; keep it unless another
      // edit changed the schedule or enabled state meanwhile.
      const keepsStoredNextRun = sql`(
        ${keptSchedule === null ? 0 : 1} = 1
        AND scheduled_tasks.schedule_json IN (
          excluded.schedule_json,
          ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
        )
        AND scheduled_tasks.enabled = excluded.enabled
      )`;
      return sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          send_mode,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_from_json,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          webhook_token,
          webhook_secret
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.sendMode},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdFrom === undefined ? null : JSON.stringify(task.createdFrom)},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${webhook.token},
          ${webhook.secret}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          creation_source = excluded.creation_source,
          updated_at = excluded.updated_at,
          next_run_at = CASE
            -- A waiting preparation retry would run the prompt as it was sent before this save.
            WHEN ${keepsStoredNextRun} THEN
              CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE scheduled_tasks.next_run_at END
            ELSE excluded.next_run_at
          END,
          -- A replaced next_run_at drops the postponed run's retry time, so the run ends as failed.
          last_run_status = CASE
            WHEN scheduled_tasks.usage_limit_message IS NOT NULL AND NOT ${keepsStoredNextRun}
            THEN 'failed' ELSE scheduled_tasks.last_run_status
          END,
          last_run_error = CASE
            WHEN scheduled_tasks.usage_limit_message IS NOT NULL AND NOT ${keepsStoredNextRun}
            THEN scheduled_tasks.usage_limit_message ELSE scheduled_tasks.last_run_error
          END,
          usage_limit_message = CASE
            WHEN ${keepsStoredNextRun} THEN scheduled_tasks.usage_limit_message ELSE NULL
          END,
          usage_limit_attempts = CASE
            WHEN ${keepsStoredNextRun} THEN scheduled_tasks.usage_limit_attempts ELSE 0
          END,
          -- A running task keeps the ids of the postponed run it consumed until the run ends.
          usage_limit_thread_id = CASE
            WHEN ${keepsStoredNextRun} OR scheduled_tasks.last_run_status = 'running'
            THEN scheduled_tasks.usage_limit_thread_id ELSE NULL
          END,
          usage_limit_run_id = CASE
            WHEN ${keepsStoredNextRun} OR scheduled_tasks.last_run_status = 'running'
            THEN scheduled_tasks.usage_limit_run_id ELSE NULL
          END,
          pending_outcome_schedule_stamp = CASE
            WHEN ${keepsStoredNextRun} THEN scheduled_tasks.pending_outcome_schedule_stamp ELSE NULL
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );
    };

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    // Saves the occurrence before the send: a non-webhook run names its turn, the postponed run it
    // consumes keeps its ids, and next_run_at already holds the run after this one. Until the send
    // is accepted, a restart sends this same occurrence again (see the recovery below).
    const markRunning = (
      id: ScheduledTaskId,
      read: ScheduledTaskRow,
      startedAtIso: string,
      nextRunAtIso: string | null,
      webhookDeliveryId?: string,
      dispatch?: { readonly threadId: ThreadId; readonly messageId: MessageId },
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [consumed] = yield* sql<{ thread_id: string; run_id: string }>`
              INSERT OR IGNORE INTO scheduled_task_consumed_usage_limits (thread_id, run_id)
              SELECT usage_limit_thread_id, usage_limit_run_id FROM scheduled_tasks
              WHERE task_id = ${id} AND usage_limit_message IS NOT NULL
                AND usage_limit_thread_id IS NOT NULL AND usage_limit_run_id IS NOT NULL
              RETURNING thread_id, run_id
            `;
            const rows = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET updated_at = ${startedAtIso},
                  last_run_at = ${startedAtIso},
                  next_run_at = ${nextRunAtIso},
                  last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
                  last_run_status = 'running',
                  last_run_error = NULL,
                  last_run_queued = 0,
                  usage_limit_message = NULL,
                  pending_outcome_thread_id = ${dispatch?.threadId ?? null},
                  pending_outcome_message_id = ${dispatch?.messageId ?? null},
                  pending_outcome_schedule_stamp = NULL
              WHERE task_id = ${id}
                AND ${sql.and(RUN_SETTINGS.map((column) => sql`${sql(column)} IS ${read[column]}`))}
              RETURNING task_id
            `;
            if (rows.length > 0) {
              // A row read as running was left by a run that could not be recovered. This run
              // replaces that occurrence, so it also takes the postponed run it had consumed.
              const inherited =
                read.last_run_status === "running" &&
                read.usage_limit_message === null &&
                read.usage_limit_thread_id !== null &&
                read.usage_limit_run_id !== null
                  ? { thread_id: read.usage_limit_thread_id, run_id: read.usage_limit_run_id }
                  : null;
              return consumed ?? inherited;
            }
            // Failed inside, so the usage limit it consumed goes back with the rest.
            const saved = yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id = ${id}`;
            return yield* saved.length > 0
              ? new TaskChangedWhileStarting()
              : taskError("Schedule task not found.", { taskId: id });
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isTaskChangedWhileStarting(cause) || isScheduledTaskError(cause)
              ? cause
              : taskError("Could not mark schedule task as running.", { taskId: id, cause }),
          ),
        );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      /** The thread accepted the message but its turn has not taken it yet. */
      readonly queued: boolean;
      readonly startedAtIso: string;
      /** The stored schedule the run started from. */
      readonly startedSchedule: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            last_run_queued = ${input.queued ? 1 : 0},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            -- Only NULL-ness matters: a schedule edit clears it, which blocks a late postponement.
            -- The run already cleared it, so an edit during the run is seen in the schedule.
            pending_outcome_schedule_stamp = CASE
              WHEN ${input.pendingOutcome === null ? 0 : 1} = 1
                AND schedule_json = ${input.startedSchedule}
              THEN 'valid' ELSE NULL
            END,
            usage_limit_attempts = CASE
              WHEN ${input.pendingOutcome === null ? 1 : 0} = 1 THEN 0 ELSE usage_limit_attempts
            END,
            usage_limit_thread_id = NULL,
            usage_limit_run_id = NULL,
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // Fails when the thread cannot be read, so each caller picks its own safe side.
    const threadAcceptedMessage = Effect.fn("ScheduledTaskService.threadAcceptedMessage")(
      function* (threadId: ThreadId, messageId: MessageId) {
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null) return false;
        // A steer that restarts the run replaces its userMessageId, but the message stays.
        const { runs, messages } = yield* threadManagement.getProjectThreadRecords(
          { projectId: shell.projectId, threadId },
          ["runs", "messages"],
          { messageIds: [messageId], scheduledRunMessageId: messageId },
        );
        return (
          runs.some((run) => run.userMessageId === messageId) ||
          messages.some((message) => message.id === messageId)
        );
      },
    );

    // A crash-left run whose send the thread already accepted is a dispatched run, not a failure.
    // Returns the thread that took it. A failed or unreadable lookup counts as not accepted,
    // which keeps the old failed record.
    const acceptedDispatchThread = Effect.fn("ScheduledTaskService.acceptedDispatchThread")(
      function* (taskId: string | null) {
        const [pending] = yield* sql<{
          thread_id: ThreadId | null;
          message_id: MessageId | null;
        }>`
          SELECT pending_outcome_thread_id AS thread_id, pending_outcome_message_id AS message_id
          FROM scheduled_tasks WHERE task_id IS ${taskId} AND last_run_status = 'running'
        `;
        if (pending?.thread_id == null || pending.message_id == null) return null;
        return (yield* threadAcceptedMessage(pending.thread_id, pending.message_id))
          ? pending.thread_id
          : null;
      },
      Effect.orElseSucceed(() => null),
    );

    // A send can fail after the thread took the message; its retry turn then runs there, so the
    // postponed run goes back to the thread only when the send surely did not land. An unknown
    // destination or an unreadable thread keeps the claim, which avoids running the turn twice.
    const handsBackLimit = (handBack: LimitHandBack | undefined) =>
      handBack?.threadId == null
        ? Effect.succeed(false)
        : threadAcceptedMessage(handBack.threadId, handBack.messageId).pipe(
            Effect.map((accepted) => !accepted),
            Effect.orElseSucceed(() => false),
          );
    // The thread may take the send after handsBackLimit read it, so the delete itself checks the
    // command's receipt, which commits with the message. A late accept then keeps the claim.
    const releaseConsumedLimit = (handBack: LimitHandBack) =>
      sql`
        DELETE FROM scheduled_task_consumed_usage_limits
        WHERE thread_id = ${handBack.consumed.thread_id} AND run_id = ${handBack.consumed.run_id}
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_command_receipts
            WHERE status = 'accepted'
              AND command_id = ${scheduledMessageCommandId(handBack.messageId)}
          )
      `;

    // Recover a first binding a launch never made, under bindThread's conditions. Only the
    // persisted window knows the launch still owes it: a new_thread dispatch never does, and one
    // that bound clears it, so a later unbind or mode change is not undone.
    const recoveredWebhookThread = sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND EXISTS (
          SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = scheduled_tasks.last_run_webhook_delivery_id
            AND json_extract(p.task_json, '$.owesThreadBinding') = 1
        )
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
          || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;

    const reserveTask = (id: ScheduledTaskId) =>
      Ref.modify(activeRuns, (active) =>
        active.has(id) ? [false, active] : [true, new Set(active).add(id)],
      );
    const unreserveTask = (id: ScheduledTaskId) =>
      Ref.update(activeRuns, (active) => {
        const next = new Set(active);
        next.delete(id);
        return next;
      });

    // Releases whose write failed, retried on each poll and before the task's next run. Keyed by
    // run, not task: a later run that fails before it marks the row must not replace the release
    // the row still needs. Each runs under the task's reservation.
    const failedReleases = new Map<
      string,
      { readonly taskId: ScheduledTaskId; readonly release: Effect.Effect<boolean> }
    >();
    const releaseKey = (taskId: ScheduledTaskId, startedAtIso: string) =>
      `${taskId}:${startedAtIso}`;
    // Startup recoveries whose write failed, by task id. `settle` runs under the caller's
    // reservation. A new run that takes the row drops its entry.
    const startupRetries = new Map<
      string,
      { readonly retry: Effect.Effect<void>; readonly settle: Effect.Effect<boolean> }
    >();

    // What an earlier run or restart still owes the row must land before a new run overwrites it:
    // the outcome, the first thread and the postponed run exist nowhere else.
    const settleEarlierRun = Effect.fn("ScheduledTaskService.settleEarlierRun")(function* (
      taskId: ScheduledTaskId,
    ) {
      let settled = true;
      for (const [key, entry] of failedReleases) {
        if (entry.taskId !== taskId) continue;
        if (yield* entry.release) failedReleases.delete(key);
        else settled = false;
      }
      const recovery = startupRetries.get(taskId);
      if (recovery !== undefined && !(yield* recovery.settle)) settled = false;
      if (!settled) return yield* taskError("Could not record schedule task run.", { taskId });
    });

    // One transaction with the recorded outcome, so a failed write leaves both to the next try.
    const bindFirstThread = (task: ScheduledTask, threadId: ThreadId, recovered: boolean) => sql`
      UPDATE scheduled_tasks SET thread_id = ${threadId}
      WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
        AND project_id = ${task.projectId}
        AND thread_id IS NULL AND thread_mode != 'new_thread'
        ${
          recovered
            ? sql`AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads t
                WHERE t.thread_id = ${threadId} AND t.project_id = ${task.projectId}
                  AND t.deleted_at IS NULL
              )`
            : sql``
        }
    `;

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever. The dispatch may already have gone out, so the run
    // keeps the next run markRunning saved. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        persistedWebhook: boolean,
        handBack?: LimitHandBack,
        /** The task as this run launched its first thread, while that thread is not bound yet. */
        owesBinding?: ScheduledTask,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) {
          // A task deleted mid-run has no row to record on, but the postponed run it consumed
          // still goes back unless the thread took the send.
          if (handBack !== undefined && (yield* handsBackLimit(handBack)))
            yield* releaseConsumedLimit(handBack);
          return;
        }
        // markRunning stored the destination before the send; unless the thread took it, drop it
        // so the next start does not resume a watch for a turn that never began.
        const acceptedThreadId = yield* acceptedDispatchThread(task.id);
        const accepted = acceptedThreadId !== null;
        const releaseLimit = !accepted && (yield* handsBackLimit(handBack));
        const released = sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              thread_id = ${recoveredWebhookThread},
              pending_outcome_thread_id = CASE WHEN ${accepted ? 1 : 0} = 1 THEN pending_outcome_thread_id ELSE NULL END,
              pending_outcome_message_id = CASE WHEN ${accepted ? 1 : 0} = 1 THEN pending_outcome_message_id ELSE NULL END,
              pending_outcome_schedule_stamp = CASE WHEN ${accepted ? 1 : 0} = 1 THEN pending_outcome_schedule_stamp ELSE NULL END,
              usage_limit_attempts = CASE WHEN ${accepted ? 1 : 0} = 1 THEN usage_limit_attempts ELSE 0 END,
              updated_at = ${iso(now)},
              usage_limit_thread_id = NULL,
              usage_limit_run_id = NULL,
              run_count = run_count + ${persistedWebhook ? 0 : 1}
          WHERE task_id = ${task.id} AND last_run_status = 'running'
            AND last_run_at = ${startedAtIso}
          RETURNING task_id
        `;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            // A run that already recorded its outcome decided the claim itself.
            const rows = yield* released;
            if (rows.length === 0) return;
            if (releaseLimit && handBack !== undefined) yield* releaseConsumedLimit(handBack);
            if (owesBinding !== undefined && acceptedThreadId !== null)
              yield* bindFirstThread(owesBinding, acceptedThreadId, true);
          }),
        );
        yield* notifyChanged;
      },
      (effect, task, startedAtIso, _message, _persistedWebhook, _handBack, _owesBinding) =>
        effect.pipe(
          Effect.catch((cause) => {
            failedReleases.set(releaseKey(task.id, startedAtIso), {
              taskId: task.id,
              release: Effect.isSuccess(effect),
            });
            return Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            });
          }),
        ),
    );

    // Reads every run row but only the candidate runs' messages, so the cost per
    // due interval tracks the thread's run count, not its transcript.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs, providerThreads } = yield* threadManagement.getThreadRecords(threadId, [
        "runs",
        "providerThreads",
      ]);
      const queued = runs.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting = runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const { messages } =
        queued.length === 0
          ? { messages: [] }
          : yield* threadManagement.getThreadRecords(threadId, ["messages"], {
              messageIds: queued.map((run) => run.userMessageId),
            });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      if (occurrences.some((run) => run.queueHeld === true)) return { state: "held" as const };
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      if (firstQueued !== undefined && message !== undefined) {
        return { state: "queued" as const, runId: firstQueued.id, message };
      }
      if (awaiting.length === 0) return null;
      // A steer that restarts a run replaces its userMessageId, so look at every user message the
      // run took. Clock order is no guide: a stepped-back clock dates a steer before its start.
      const { messages: awaitingMessages } = yield* threadManagement.getThreadRecords(
        threadId,
        ["messages"],
        { messageRunIds: awaiting.map((run) => run.id), messageRoles: ["user"] },
      );
      return awaitingMessages.some((message) => message.scheduledTaskId === taskId)
        ? { state: "awaiting" as const }
        : null;
    });

    // A failed write only costs the binding. A thread deleted before the binding landed already
    // ran its task cleanup, so apply it here; an unconfirmed lookup keeps the binding. A launch
    // whose reply was lost binds only a live thread, as restart recovery does, and never cleans up.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (
        task: ScheduledTask,
        threadId: ThreadId,
        webhookDeliveryId?: string,
        recovered = false,
        onBound: () => void = () => {},
      ) {
        const bind = bindFirstThread(task, threadId, recovered);
        // Together, so a restart cannot find the window still owing a binding that was made.
        yield* webhookDeliveryId === undefined
          ? bind
          : sql.withTransaction(
              bind.pipe(
                Effect.andThen(sql`UPDATE scheduled_task_webhook_pending
                  SET task_json = json_remove(task_json, '$.owesThreadBinding')
                  WHERE delivery_id = ${webhookDeliveryId}`),
              ),
            );
        onBound();
        if (recovered) return;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A run that hit a usage limit waits for it to lift instead of failing: next_run_at becomes
    // the retry time and the message marks the wait. False leaves the run to be recorded as failed.
    const deferForUsageLimit = Effect.fn("ScheduledTaskService.deferForUsageLimit")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      run: {
        readonly id: RunId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        readonly model: string;
      },
      failure: OrchestrationV2ProviderFailure,
    ) {
      const nowMs = DateTime.toEpochMillis(yield* localNow);
      const reportedResetMs = futureResetMs(failure.resetAt, nowMs);
      // Webhook runs carry their own delivery prompt, which the scheduler cannot replay.
      const [stored] = yield* sql<{ attempts: number }>`
        SELECT usage_limit_attempts AS attempts FROM scheduled_tasks
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso} AND enabled = 1
          AND json_extract(schedule_json, '$.type') <> 'webhook'
      `.pipe(NodeSqliteClient.readOnly);
      if (stored === undefined) return false;
      const resetMs =
        reportedResetMs ??
        exhaustedWindowsResetMs(
          yield* usageLimitWindows(run.providerInstanceId).pipe(Effect.orElseSucceed(() => [])),
          run.model,
          nowMs,
        );
      const plan = planUsageLimitRetry({ resetMs, attempts: stored.attempts, nowMs });
      if (plan === null) return false;
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${iso(DateTime.makeUnsafe(plan.retryAtMs))},
            updated_at = ${iso(DateTime.makeUnsafe(nowMs))},
            last_run_status = 'succeeded',
            last_run_error = NULL,
            usage_limit_message = ${failure.message},
            usage_limit_attempts = ${plan.attempts},
            usage_limit_thread_id = ${run.threadId},
            usage_limit_run_id = ${run.id},
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL,
            pending_outcome_schedule_stamp = NULL
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso} AND enabled = 1
          -- A schedule change invalidates the pending run's schedule stamp.
          AND pending_outcome_schedule_stamp IS NOT NULL
          AND NOT ${usageLimitRetryClaimExists(sql, "thread", run.threadId, run.id)}
          AND (last_run_status = 'succeeded'
            OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
        RETURNING task_id
      `;
      if (updated.length === 0) return false;
      yield* Effect.logInfo("Postponing schedule task run for a usage limit", {
        taskId,
        retryAt: iso(DateTime.makeUnsafe(plan.retryAtMs)),
        attempt: plan.attempts,
      });
      yield* notifyChanged;
      return true;
    });

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const finished = sql`
        UPDATE scheduled_tasks
        SET next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
            pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL,
            pending_outcome_schedule_stamp = NULL, usage_limit_attempts = 0,
            last_run_queued = 0
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
        RETURNING task_id
      `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void)));
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      // The message names its run even after a steer that restarted the run replaced its
      // userMessageId, and it moves along when Send now or a requeue gives it another run.
      const readMessageRunId = threadManagement
        .getProjectThreadRecords(thread, ["runs", "messages"], {
          messageIds: [messageId],
          scheduledRunMessageId: messageId,
        })
        .pipe(
          Effect.map(
            ({ runs, messages }) =>
              messages.find((message) => message.id === messageId)?.runId ??
              runs.find((run) => run.userMessageId === messageId)?.id,
          ),
        );
      const clearHeldWarning = (fromContinuation = false) =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed'
            ${fromContinuation ? sql`` : sql`AND last_run_error = ${HELD_OCCURRENCE_ERROR}`}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      const readAllRuns = threadManagement
        .getProjectThreadRecords(thread, ["runs"])
        .pipe(Effect.map(({ runs }) => runs));
      const isThreadRetry = (candidate: OrchestrationV2Run) =>
        candidate.usageLimitContinuationOfRunId !== undefined ||
        candidate.manualContinuationOfRunId !== undefined;
      const isUnsentCancelledRetry = (candidate: OrchestrationV2Run) =>
        candidate.status === "cancelled" &&
        candidate.startedAt === null &&
        isThreadRetry(candidate);
      // `resumed` once the thread, not the task, owns the retry: postponing then would send the
      // prompt again. A restart's continuation is still the task's own turn.
      const followContinuation = (
        start: OrchestrationV2Run,
        runs: ReadonlyArray<OrchestrationV2Run>,
      ) => {
        const ordered = runs.toSorted((left, right) => left.ordinal - right.ordinal);
        let active = start;
        let resumed = isThreadRetry(start);
        for (const seen = new Set<RunId>([start.id]); ;) {
          const next = ordered.find(
            (candidate) =>
              !seen.has(candidate.id) &&
              !isUnsentCancelledRetry(candidate) &&
              (candidate.restartContinuationOfRunId === active.id ||
                candidate.usageLimitContinuationOfRunId === active.id ||
                (active.status === "failed" && candidate.manualContinuationOfRunId === active.id)),
          );
          if (next === undefined) return { run: active, resumed };
          seen.add(next.id);
          active = next;
          resumed ||= isThreadRetry(next);
        }
      };
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run of the task replaces this watch, and a deleted task ends it.
      while (true) {
        const [stillThisRun] = yield* sql<{ readonly retrying: number }>`
          SELECT ${awaitsPreparationRetry} AS retrying FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
        `;
        if (stillThisRun === undefined) return;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const messageRunId = yield* readMessageRunId;
        if (messageRunId == null) return yield* finished;
        const { runs: messageRuns } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["runs"],
          { runIds: [messageRunId] },
        );
        const baseRun = messageRuns.find((candidate) => candidate.id === messageRunId);
        if (baseRun === undefined) return yield* finished;
        // Only an ended run is continued, so a watch on a live one does not read every run.
        const { run: current, resumed } = ThreadManagementService.isTerminalRunStatus(
          baseRun.status,
        )
          ? followContinuation(baseRun, yield* readAllRuns)
          : { run: baseRun, resumed: false };
        const runId = current.id;
        const isContinuation = runId !== messageRunId;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== messageRunId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // The thread's own Retry prepared the run again before the scheduler did.
        if (
          stillThisRun.retrying === 1 &&
          current.status !== "failed" &&
          (yield* sql`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId} AND ${awaitsPreparationRetry}
            RETURNING task_id
          `).length > 0
        )
          yield* notifyChanged;
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning(isContinuation))) || changed)
            yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== messageRunId) continue;
        if (run.id !== messageRunId && isUnsentCancelledRetry(run)) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (baseRun.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, {
            messageId,
            runId: messageRunId,
          });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a continuation runs.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([messageRunId, runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== messageRunId) continue;
          if (
            unread.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === messageId &&
                item.status === "pending",
            )
          ) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== messageRunId) continue;
            undelivered = true;
          }
        }
        if (run.status === "completed" && !undelivered) {
          const cleared = yield* clearHeldWarning(isContinuation || run.id !== messageRunId);
          // Read now, not at dispatch, so a switch during the turn applies. Unreadable settings keep
          // the task: deleting it cannot be undone, and the owner may have turned this off.
          const deleteSpent = yield* serverSettings.getSettings.pipe(
            Effect.map((settings) => settings.deleteOneTimeTasksAfterSuccess),
            Effect.orElseSucceed(() => false),
          );
          // Keeping the task still settles the completion: a restart must not decide it again
          // under a setting turned on later.
          const removed = deleteSpent
            ? yield* sql`
                DELETE FROM scheduled_tasks
                WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
                  AND pending_outcome_message_id = ${messageId}
                  AND last_run_status = 'succeeded' AND next_run_at IS NULL
                  AND json_extract(schedule_json, '$.type') = 'once'
                  AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
                RETURNING task_id
              `
            : [];
          if (cleared || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        const failure = latestRootProviderFailure(run, turnItems);
        if (failure?.class === "usage_limit" && !undelivered && !resumed) {
          const { turnItems: sent } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([messageRunId, runId, run.id])],
              turnItemTypes: ["user_message"],
            },
          );
          // A turn this prompt only joined belongs to the thread, which resumes it itself.
          // Postponing would claim that turn and send the prompt again.
          const joined = sent.some(
            (item) =>
              item.type === "user_message" &&
              item.messageId === messageId &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
          );
          if (
            !joined &&
            (yield* deferForUsageLimit(
              taskId,
              startedAtIso,
              {
                id: run.id,
                threadId,
                providerInstanceId: run.providerInstanceId,
                model: run.modelSelection.model,
              },
              failure,
            ))
          ) {
            return;
          }
        }
        const error =
          failure?.message ??
          (run.status === "completed"
            ? "The turn ended without reading this prompt."
            : UNSUCCESSFUL_RUN_ERRORS[run.status]);
        // The prompt never reached the agent and Git called its failure temporary, so a used
        // one-time task prepares this run again: after as long as it has already waited,
        // between a minute and an hour, for a day.
        const waitedMs = (yield* Clock.currentTimeMillis) - Date.parse(startedAtIso);
        const retriesPreparation =
          failure?.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
          failure.retryable === true;
        const retryAt =
          retriesPreparation && waitedMs < PREPARATION_RETRY_WINDOW_MS
            ? iso(
                DateTime.makeUnsafe(
                  Date.parse(startedAtIso) +
                    waitedMs +
                    Math.min(
                      Math.max(waitedMs, PREPARATION_RETRY_MIN_MS),
                      PREPARATION_RETRY_MAX_MS,
                    ),
                ),
              )
            : null;
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql<{ readonly retrying: number }>`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0,
              -- The watch can go on, but this occurrence no longer postpones or counts attempts.
              pending_outcome_schedule_stamp = NULL, usage_limit_attempts = 0
              ${
                retryAt === null
                  ? sql``
                  : sql`, next_run_at = CASE
                      WHEN enabled = 1 AND next_run_at IS NULL AND ${usedOnce}
                      THEN ${retryAt} ELSE next_run_at END`
              }
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR})
              ${isContinuation || run.id !== messageRunId ? sql`OR (last_run_status = 'failed' AND last_run_error IS NOT ${error})` : sql``})
          RETURNING ${awaitsPreparationRetry} AS retrying
        `;
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        // Usage-limit recovery continues the thread in a new run; keep following until it settles.
        if (run.status === "failed" && !undelivered && failure?.class === "usage_limit") {
          const waitFromSequence = yield* threadManagement.getThreadEventSequence(threadId);
          const latestShell = yield* threadManagement.getThreadShell(threadId);
          if (latestShell === null || latestShell.deletedAt !== null) return yield* finished;
          const afterRuns = yield* readAllRuns;
          const mergedRuns = afterRuns.some((c) => c.id === run.id)
            ? afterRuns
            : [...afterRuns, run];
          if (followContinuation(run, mergedRuns).run.id !== run.id) continue;
          if (latestExecutedRun(mergedRuns)?.id !== run.id) return yield* finished;
          const chain = usageLimitContinuationChain(run, mergedRuns);
          const chainItems =
            chain.length <= 1
              ? turnItems
              : (yield* threadManagement.getProjectThreadRecords(thread, ["turnItems"], {
                  turnItemRunIds: chain.map((c) => c.id),
                  turnItemTypes: ["error"],
                  turnItemStatuses: ["failed"],
                })).turnItems;
          const resetAt = usageLimitRecoveryResetAt(run, chain, chainItems);
          const armed =
            latestShell.limitRecovery?.runId === run.id &&
            latestShell.limitRecovery.autoResume === true;
          const graceAnchorMs =
            resetAt !== null
              ? Date.parse(resetAt)
              : DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
          const remainingGraceMs =
            graceAnchorMs + MAX_OVERDUE_ARM_MS - (yield* Clock.currentTimeMillis);
          if (armed || remainingGraceMs >= 0) {
            yield* threadManagement
              .streamStoredEventsFrom({ threadId, afterSequence: waitFromSequence })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "thread.deleted" ||
                    (event.type === "run.created" && event.payload.id !== run.id) ||
                    (event.type === "run.updated" &&
                      event.payload.id !== run.id &&
                      event.payload.status !== "queued"),
                ),
                Stream.runHead,
                Effect.timeoutOption(
                  armed ? RUN_OUTCOME_WAIT_MS : Math.min(RUN_OUTCOME_WAIT_MS, remainingGraceMs + 1),
                ),
              );
            continue;
          }
        }
        // The scheduler or the thread's Retry prepares this run again; follow it from there.
        // A later run means the thread was taken up by hand, which ends the retry.
        if (
          retriesPreparation &&
          (updated[0] ?? stillThisRun).retrying === 1 &&
          latestExecutedRun(yield* readAllRuns)?.id === run.id
        ) {
          yield* threadManagement.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "thread.deleted" ||
                event.type === "run.created" ||
                (event.type === "run.updated" &&
                  event.payload.id === run.id &&
                  event.payload.status !== "failed"),
            ),
            Stream.runHead,
            Effect.timeoutOption(RUN_OUTCOME_WAIT_MS),
          );
          continue;
        }
        return yield* finished;
      }
    });

    // The thread can move to another project while its run is watched, and every read names the
    // project. Reads under the old one then find no thread, so the watch starts over in the new one.
    // It also starts over for a deleted thread, which ends it.
    const followRunOutcome = (
      ...args: Parameters<typeof recordRunOutcome>
    ): ReturnType<typeof recordRunOutcome> =>
      recordRunOutcome(...args).pipe(
        Effect.catchTags({
          ThreadManagementThreadNotFoundError: (error) =>
            threadManagement
              .getThreadShell(error.threadId)
              .pipe(
                Effect.flatMap((shell) =>
                  shell?.deletedAt === null && shell.projectId === error.projectId
                    ? Effect.fail(error)
                    : followRunOutcome(...args),
                ),
              ),
        }),
      );

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      followRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, taskId),
        Effect.asVoid,
      );

    const runningGates = new Map<ScheduledTaskId, Deferred.Deferred<"stopped">>();
    /** Ends the gate script a deleted or paused task is still waiting on. */
    const stopGate = (id: ScheduledTaskId) =>
      Effect.suspend(() => {
        const gate = runningGates.get(id);
        return gate === undefined ? Effect.void : Deferred.succeed(gate, "stopped");
      });

    type GateOutcome =
      | "passed"
      | "stopped"
      | { readonly skipped: number }
      | { readonly failed: string };

    const runGate = Effect.fn("ScheduledTaskService.runGate")(function* (
      task: ScheduledTask,
      script: string,
    ): Effect.fn.Return<GateOutcome> {
      if (Option.isNone(processRunner)) {
        return { failed: "Gate scripts cannot run on this server." };
      }
      // A bound run works in its thread's folder and mode, whatever the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return { failed: "Could not find the thread for the gate script." };
      }
      // The script runs outside the agent's sandbox and can call files the agent may write, so
      // below Full access it would let the agent run code there.
      if (fullAccessOff !== undefined) {
        return { failed: `Gate scripts run only in Full access. ${fullAccessOff}` };
      }
      if ((thread ?? task).runtimeMode !== "full-access") {
        return {
          failed: `Gate scripts run only in Full access. Switch the ${thread === null ? "task" : "thread"} to Full access, or remove the script.`,
        };
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) {
        return { failed: "Could not find the project folder for the gate script." };
      }
      const platform = yield* HostProcess.Platform;
      const onWindows = platform === "win32";
      const hostEnvironment = yield* HostProcess.Environment;
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: onWindows ? "cmd.exe" : "/bin/sh",
          args: [onWindows ? windowsGateScript(script) : script],
          shell: true,
          cwd: folder,
          env: gateScriptEnv(hostEnvironment, platform),
          ignoreStdio: true,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) {
        return { failed: `Gate script could not run: ${result.failure.message}` };
      }
      const { code, timedOut } = result.success;
      if (timedOut || code === null) {
        return { failed: `Gate script timed out after ${GATE_TIMEOUT}.` };
      }
      if (code === 0) return "passed";
      return (onWindows ? WINDOWS_SHELL_START_FAILURES : POSIX_SHELL_START_FAILURES).has(code)
        ? { failed: `Gate script could not start: the shell exited with code ${code}.` }
        : { skipped: code };
    });

    const checkGate = (task: ScheduledTask, script: string) =>
      Effect.suspend(() => {
        const stop = Deferred.makeUnsafe<"stopped">();
        runningGates.set(task.id, stop);
        return Effect.raceFirst(runGate(task, script), Deferred.await(stop)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (runningGates.get(task.id) === stop) runningGates.delete(task.id);
            }),
          ),
        );
      });

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      slot?: DateTime.DateTime,
      /** The saved occurrence a restart sends again, with its own start, ids and destination. */
      replay?: OccurrenceReplay,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const now = yield* localNow;
      const startedAt =
        replay === undefined
          ? now
          : DateTime.setZone(DateTime.makeUnsafe(replay.startedAtIso), now.zone);
      const startedAtIso = replay?.startedAtIso ?? iso(startedAt);
      let persistedWebhook = false;
      // Set once markRunning consumes a postponed run, so every failure path can hand it back. A
      // replay holds the one its saved occurrence consumed from the start.
      let handBack: LimitHandBack | undefined =
        replay?.claim == null
          ? undefined
          : {
              consumed: replay.claim,
              threadId: replay.threadId,
              messageId: MessageId.make(
                `scheduled-task-message:${directRunFireKey(task.id, startedAt, replay.trigger)}`,
              ),
            };
      let unboundLaunch: ScheduledTask | undefined;
      const start = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const found = yield* findTaskAndRow(task.id);
        const active = found?.task ?? null;
        // A replay finishes only the occurrence the restart found. One deleted, paused or replaced
        // since then is dropped, and its postponed run goes back unless the send landed.
        if (
          replay !== undefined &&
          (active === null ||
            !active.enabled ||
            (yield* sql`
              SELECT 1 FROM scheduled_tasks
              WHERE task_id = ${active.id} AND last_run_status = 'running'
                AND last_run_at = ${replay.startedAtIso}
            `.pipe(NodeSqliteClient.readOnly)).length === 0)
        ) {
          if (active !== null) {
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  pending_outcome_thread_id = NULL,
                  pending_outcome_message_id = NULL,
                  pending_outcome_schedule_stamp = NULL,
                  usage_limit_attempts = 0,
                  usage_limit_thread_id = NULL,
                  usage_limit_run_id = NULL,
                  run_count = run_count + 1
              WHERE task_id = ${active.id} AND last_run_status = 'running'
                AND last_run_at = ${replay.startedAtIso}
            `;
            yield* notifyChanged;
          }
          if (handBack !== undefined && (yield* handsBackLimit(handBack))) {
            yield* releaseConsumedLimit(handBack);
          }
          return { task: active ?? task, threadId: null, dispatchFailed: false };
        }
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          replay === undefined &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const pendingMessageId = found!.row.pending_outcome_message_id;
        // A used one-time task is due again only to prepare its failed run's workspace once
        // more, never to launch or send: the run already holds the prompt. Decided from the
        // row as read, so losing the claim below (the thread's own Retry won) launches nothing.
        // A Run now that failed before the task's time left its occurrence unused.
        if (
          trigger === "scheduled" &&
          replay === undefined &&
          pendingMessageId !== null &&
          active.schedule.type === "once" &&
          active.lastRunStatus === "failed" &&
          active.lastRunAt !== null &&
          Date.parse(active.lastRunAt) >= Date.parse(active.schedule.runAt)
        ) {
          const [retry] = yield* sql<{
            readonly threadId: ThreadId;
            readonly startedAtIso: string;
          }>`
            UPDATE scheduled_tasks
            SET next_run_at = NULL, last_run_status = 'succeeded', last_run_error = NULL
            WHERE task_id = ${active.id} AND pending_outcome_message_id = ${pendingMessageId}
              AND ${awaitsPreparationRetry}
            RETURNING pending_outcome_thread_id AS "threadId", last_run_at AS "startedAtIso"
          `.pipe(
            Effect.mapError((cause) =>
              taskError("Could not start schedule task retry.", { taskId: active.id, cause }),
            ),
          );
          if (retry === undefined) return { task: active, threadId: null, dispatchFailed: false };
          const retried = yield* threadManagement
            .getThreadRecords(retry.threadId, ["messages"], { messageIds: [pendingMessageId] })
            .pipe(
              Effect.flatMap(({ messages }) => {
                const runId = messages.find((message) => message.id === pendingMessageId)?.runId;
                return runId == null
                  ? Effect.succeed(false)
                  : threadLaunch
                      .retryPreparation({
                        commandId: CommandId.make(
                          `scheduled-task-retry:${active.id}:${startedAtIso}`,
                        ),
                        threadId: retry.threadId,
                        runId,
                      })
                      .pipe(Effect.as(true));
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not retry scheduled task workspace preparation", {
                  taskId: active.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          // A refused retry leaves the failure as it was recorded, with nothing left to
          // wait for; a started one is followed like the first attempt.
          if (retried) {
            yield* watchRunOutcome(active.id, retry.startedAtIso, retry.threadId, pendingMessageId);
          } else {
            yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed', last_run_error = ${active.lastRunError},
                    pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
                WHERE task_id = ${active.id} AND last_run_at = ${retry.startedAtIso}
                  AND pending_outcome_message_id = ${pendingMessageId}
                  AND last_run_status = 'succeeded' AND next_run_at IS NULL
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record schedule task retry.", { taskId: active.id, cause }),
              ),
            );
          }
          yield* notifyChanged;
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        if (
          trigger === "scheduled" &&
          replay === undefined &&
          active.schedule.type !== "once" &&
          active.threadId !== null
        ) {
          const threadId = ThreadId.make(active.threadId);
          const sendMode = scheduledTaskEffectiveSendMode(active);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            pendingMessageId !== null &&
            sendMode === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return { task: active, threadId: null, dispatchFailed: false };
          }
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            threadId,
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            const promotes =
              occurrence.state === "queued" &&
              sendMode === "auto" &&
              !isSlashCommand(occurrence.message);
            // A pause or edit during the lookup wins over promoting the waiting copy.
            if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
            // A steering task sends the waiting copy now instead of adding a second one.
            const steered =
              promotes &&
              (yield* threadManagement
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make(
                    `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                  ),
                  queuedRunId: occurrence.runId,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not steer queued scheduled task", {
                      taskId: active.id,
                      queuedRunId: occurrence.runId,
                      reason: error._tag,
                    }).pipe(Effect.as(false)),
                  ),
                ));
            yield* rescheduleMissedRun(
              active,
              startedAt,
              steered
                ? "previous occurrence steered into the running turn"
                : occurrence.state === "awaiting"
                  ? "previous occurrence still awaiting background work"
                  : "previous occurrence still queued",
              occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first. A
        // resent or postponed run already passed its gate.
        if (
          trigger === "scheduled" &&
          replay === undefined &&
          active.usageLimitDeferral === undefined &&
          active.gateScript !== undefined
        ) {
          const gate = yield* checkGate(active, active.gateScript);
          // Deleting or pausing the task already settled what comes next.
          if (gate === "stopped") return { task: active, threadId: null, dispatchFailed: false };
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              // A clock step back during the gate must not offer the skipped slot again.
              DateTime.max(startedAt, yield* localNow),
              "gate script did not pass",
              "failed" in gate
                ? gate.failed
                : // A one-time task has no later run, so a silent skip would leave no trace.
                  active.schedule.type === "once"
                  ? `Gate script exited with code ${gate.skipped}, so this one-time task did not run.`
                  : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const fireKey =
          webhook === undefined
            ? directRunFireKey(active.id, startedAt, trigger)
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
        // A fresh thread takes the command's id (as MCP launches do), so it is known before launch.
        // Webhook launches keep an allocated id: an older version's receipt may hold another one.
        // A replay goes to the destination its first send named.
        const dispatchThreadId =
          replay?.threadId ??
          (active.threadId === null ? ThreadId.make(commandId) : ThreadId.make(active.threadId));
        const launches =
          replay === undefined
            ? active.threadId === null
            : dispatchThreadId === ThreadId.make(commandId);
        // The persisted window remembers that this launch binds its first thread until it has.
        const owesBinding = launches && scheduledTaskThreadMode(active) !== "new_thread";
        if (owesBinding && webhook === undefined) unboundLaunch = active;
        let bound = false;
        const onBound = () => {
          bound = true;
          unboundLaunch = undefined;
        };
        const nextRunAtIso = nextRunAfterRun(
          { ...active, lastRunAt: startedAtIso },
          startedAt,
          // A postponed run's time is a retry, not a slot of the interval.
          trigger === "scheduled" && active.usageLimitDeferral === undefined
            ? active.nextRunAt
            : null,
        );

        const consumedLimit =
          replay !== undefined
            ? replay.claim
            : webhook === undefined
              ? yield* markRunning(active.id, found!.row, startedAtIso, nextRunAtIso, undefined, {
                  threadId: dispatchThreadId,
                  messageId,
                })
              : yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const consumed = yield* markRunning(
                        active.id,
                        found!.row,
                        startedAtIso,
                        nextRunAtIso,
                        webhook.deliveryId,
                      );
                      // An immediate delivery is kept only until here: a stop from now on fails it.
                      yield* sql`DELETE FROM scheduled_task_webhook_pending
                        WHERE delivery_id = ${webhook.deliveryId} AND state = 'queued'`;
                      // Recovery must distinguish this delivery from other windows waiting on the same task.
                      const pending =
                        yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running',
                          task_json = CASE WHEN ${owesBinding ? 1 : 0} = 1
                            THEN json_set(task_json, '$.owesThreadBinding', 1)
                            ELSE json_remove(task_json, '$.owesThreadBinding') END
                        WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
                      persistedWebhook = pending.length > 0;
                      return consumed;
                    }),
                  )
                  .pipe(
                    Effect.mapError((cause) =>
                      isTaskChangedWhileStarting(cause)
                        ? cause
                        : taskError("Could not start webhook run.", { taskId: task.id, cause }),
                    ),
                  );
        if (consumedLimit !== null)
          handBack = {
            consumed: consumedLimit,
            // A webhook launch picks its thread inside the launch, so its destination is unknown.
            threadId: webhook !== undefined && active.threadId === null ? null : dispatchThreadId,
            messageId,
          };
        startupRetries.delete(active.id);

        yield* notifyChanged;

        const prompt = webhook?.prompt ?? active.prompt;
        const threadMode = scheduledTaskThreadMode(active);

        // The orchestrator queues a steer-or-start prompt that would not join the running turn as is.
        const boundMode = scheduledTaskEffectiveSendMode(active);
        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const dispatch = launches
          ? yield* Effect.exit(
              resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                Effect.flatMap((workspaceStrategy) =>
                  threadLaunch.launch({
                    commandId,
                    ...(webhook === undefined ? { threadId: dispatchThreadId } : {}),
                    projectId: active.projectId,
                    title: active.title,
                    titleRenamed: true,
                    modelSelection: active.modelSelection,
                    runtimeMode: active.runtimeMode,
                    interactionMode: active.interactionMode,
                    workspaceStrategy,
                    initialMessage: {
                      messageId,
                      scheduledTaskId: active.id,
                      text: prompt,
                      attachments: [],
                    },
                    createdBy: active.createdBy,
                    creationSource: active.creationSource,
                  }),
                ),
                Effect.map((launched) => launched.threadId),
                Effect.tap((threadId) =>
                  threadMode === "new_thread"
                    ? Effect.void
                    : bindThread(active, threadId, webhook?.deliveryId, false, onBound),
                ),
                Effect.map((threadId) => ({ threadId, queued: false })),
              ),
            )
          : yield* Effect.exit(
              // The stored selection only seeds fresh threads. A bound run
              // follows the thread's current provider, so it passes none.
              sendBound(dispatchThreadId, active.projectId, 2).pipe(
                Effect.map((sent) => ({
                  threadId: dispatchThreadId,
                  queued: sent.delivery === "queued",
                })),
              ),
            );

        // A lost reply can hide a committed command. Check on the writer so a reader
        // failure cannot strand an immediate delivery's replay key without a retry window.
        const [receipt] =
          webhook !== undefined && dispatch._tag === "Failure"
            ? yield* sql<{ aggregate_id: ThreadId }>`
                SELECT aggregate_id FROM orchestration_command_receipts
                WHERE command_id = ${commandId} AND status = 'accepted'
              `.pipe(Effect.onError(() => Ref.set(webhook.dispatched, true)))
            : [];
        const result =
          receipt === undefined
            ? dispatch
            : Exit.succeed({ threadId: receipt.aggregate_id, queued: false });
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value.threadId : null;
        const lastRunQueued = runSucceeded && result.value.queued;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // A launch whose reply was lost, or whose binding write failed, still owes its binding;
        // nothing could have unbound it since. Without it, each later run would open a new thread.
        if (threadId !== null && owesBinding && !bound) {
          yield* bindThread(active, threadId, webhook?.deliveryId, true, onBound);
        }
        // One transaction, so an edit cannot land between reading the stored next run and
        // writing it back. The origin is read first: it reads files, and the transaction holds
        // SQLite's writer lock. The thread is read last, as close to the release as it gets.
        const origin = yield* readWebhookOrigin;
        const releaseLimit = !runSucceeded && (yield* handsBackLimit(handBack));
        const record = Effect.gen(function* () {
          // The task has given up this retry, so the thread may resume the run again.
          if (releaseLimit && handBack !== undefined) yield* releaseConsumedLimit(handBack);
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            // markRunning saved it, and an edit during the run replaced it. A replay that comes back
            // after it has passed counts on from now, as this send stands in for the missed ones.
            nextRunAt: movedOff
              ? null
              : current === null ||
                  (replay !== undefined && !isAfter(current.nextRunAt, completedAt))
                ? nextRunAfterRun(
                    { ...scheduleSource, lastRunAt: startedAtIso },
                    completedAt,
                    scheduleSource.nextRunAt,
                  )
                : current.nextRunAt,
            lastRunStatus,
            lastRunError,
            lastRunInProgress: threadId !== null,
            lastRunQueued,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            queued: lastRunQueued,
            startedAtIso,
            startedSchedule: found!.row.schedule_json,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        // The claim was decided in that transaction, so a later failure must not decide it again.
        handBack = undefined;
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId);
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      });
      // An edit saved between reading the task and marking it running decides the run instead.
      const run = start.pipe(
        Effect.retry({
          while: isTaskChangedWhileStarting,
          times: START_RETRIES,
        }),
        Effect.catchTags({
          TaskChangedWhileStarting: () =>
            Effect.fail(
              taskError("The task kept changing while this run was starting.", { taskId: task.id }),
            ),
        }),
        Effect.onError((cause) =>
          // Only a server stop interrupts the run; it leaves the saved occurrence, or the persisted
          // webhook window with any missing first thread binding, for the next start.
          (webhook === undefined || persistedWebhook) && Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : releaseStuckRun(
                task,
                startedAtIso,
                errorMessage(cause),
                persistedWebhook,
                handBack,
                unboundLaunch,
              ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      // The run outlives its caller (a client that disconnects from a manual run), not the service.
      // A replay runs on the reservation the restart took for it.
      return yield* Effect.acquireUseRelease(
        replay !== undefined ? Effect.succeed(true) : reserveTask(task.id),
        (reserved) =>
          reserved
            ? replay !== undefined
              ? run
              : Effect.andThen(settleEarlierRun(task.id), run)
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) => (reserved ? unreserveTask(task.id) : Effect.void),
      ).pipe(Effect.forkIn(serviceScope), Effect.flatMap(Fiber.join));
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(
        task,
        now,
        task.usageLimitDeferral === undefined ? task.nextRunAt : null,
      );
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
          AND updated_at = ${task.updatedAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const slotCorrections = makeSlotCorrections();
    // Saved slots are instants, so a zone change leaves them at the old zone's time of day,
    // and a clock that was ahead leaves them further away than the schedule allows.
    // The time of a postponed run or a waiting preparation is a retry, not a slot, so it stays.
    const correctSlots = Effect.fn("ScheduledTaskService.correctSlots")(function* (
      now: DateTime.Zoned,
    ) {
      const rows = yield* sql<{
        readonly task_id: string;
        readonly schedule_json: string;
        readonly next_run_at: string;
        readonly last_run_at: string | null;
        readonly saved_at: string;
      }>`
        SELECT task_id, schedule_json, next_run_at, last_run_at,
          -- A run that ends after the clock is put back still counted from its start.
          MAX(updated_at, COALESCE(last_run_at, updated_at)) AS saved_at
        FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
          AND usage_limit_message IS NULL AND NOT ${awaitsPreparationRetry}
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const schedule = yield* Effect.option(decodeScheduleJson(row.schedule_json));
        const saved = DateTime.make(row.next_run_at);
        if (Option.isNone(schedule) || Option.isNone(saved)) continue;
        const savedAt = Option.getOrUndefined(DateTime.make(row.saved_at));
        const slot =
          slotCorrections.correct(
            row.task_id,
            schedule.value,
            saved.value,
            now,
            savedAt,
            row.last_run_at === null
              ? undefined
              : Option.getOrUndefined(DateTime.make(row.last_run_at)),
          ) ?? rezonedFixedTimeSlot(schedule.value, saved.value, now);
        if (slot === null) continue;
        yield* sql`
          UPDATE scheduled_tasks SET next_run_at = ${iso(slot)}, updated_at = ${iso(now)}
          WHERE task_id = ${row.task_id} AND next_run_at = ${row.next_run_at}
            AND schedule_json = ${row.schedule_json} AND last_run_status <> 'running'
            AND usage_limit_message IS NULL
        `;
        yield* notifyChanged;
      }
    });
    // Unset until the first poll, which also covers a zone change while the server was off.
    const slotsZone = yield* Ref.make<string | null>(null);

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks")(function* () {
      for (const [key, { taskId, release }] of failedReleases) {
        yield* Effect.acquireUseRelease(
          reserveTask(taskId),
          (reserved) =>
            // A run that reserved and finished since the poll began already settled it.
            reserved && failedReleases.has(key)
              ? Effect.map(release, (done) => void (done && failedReleases.delete(key)))
              : Effect.void,
          (reserved) => (reserved ? unreserveTask(taskId) : Effect.void),
        );
      }
      for (const { retry } of startupRetries.values()) yield* retry;
      const nowMs = yield* Clock.currentTimeMillis;
      const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
      const zone = DateTime.zoneToString(now.zone);
      const uptimeMs = yield* yield* HostProcess.UptimeMillis;
      const clock = slotCorrections.observe(nowMs, uptimeMs);
      const previousZone = yield* Ref.get(slotsZone);
      // Until the time catches up, a run started while the clock was ahead can still save its
      // slot. That write ends the idle hint, so quiet polls skip the read.
      if (
        previousZone !== zone ||
        clock.returned ||
        (clock.behind && !(yield* dueTasks.isIdle(nowMs)))
      ) {
        yield* correctSlots(now).pipe(
          Effect.mapError((cause) =>
            taskError("Could not correct the next run of schedule tasks.", { cause }),
          ),
        );
        yield* Ref.set(slotsZone, zone);
        // Lists carry the zone's name, also when no slot moved.
        if (previousZone !== null && previousZone !== zone) yield* notifyChanged;
      }
      if (yield* dueTasks.isIdle(nowMs)) return;
      const readVersion = yield* dueTasks.version;
      const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL
          AND last_run_status <> 'running'
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );
      // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
      const nextRunAt = next?.next_run_at ?? null;
      if (nextRunAt === null || nextRunAt > iso(now)) {
        const nextDueAt =
          nextRunAt === null
            ? Option.some(Infinity)
            : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
        if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
          yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
        }
        return;
      }
      const tasks = yield* listDueTasks(now).pipe(
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );
      const due = tasks.flatMap((task) =>
        task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
      );
      yield* Effect.forEach(
        due,
        ({ task, dueAt }) =>
          Effect.suspend(() => {
            // A postponed run's time is a retry, not a slot of the schedule it could have missed.
            // A missed slot does not skip a later one the server is back in time for.
            const slot =
              task.usageLimitDeferral === undefined &&
              isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
            return slot === null
              ? rescheduleMissedRun(task, now, "missed", MISSED_RUN_ERROR)
              : runTask(task, "scheduled", undefined, slot);
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
            ),
            // Not awaited: a dispatch that never returns would hold the scheduler's
            // permit and stop every other task. activeRuns keeps a task to one run.
            Effect.forkIn(serviceScope, { startImmediately: true }),
          ),
        { discard: true },
      );
    });

    const watchPendingOutcomes = (only?: ScheduledTaskId) =>
      sql<{
        task_id: ScheduledTaskId;
        last_run_at: string;
        pending_outcome_thread_id: ThreadId;
        pending_outcome_message_id: MessageId;
      }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
        -- A running row's message is a saved occurrence still being sent, not a turn to watch.
        AND last_run_status <> 'running'
        ${only === undefined ? sql`` : sql`AND task_id = ${only}`}
    `.pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows,
            (row) =>
              watchRunOutcome(
                row.task_id,
                row.last_run_at,
                row.pending_outcome_thread_id,
                row.pending_outcome_message_id,
              ),
            { discard: true },
          ),
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
        ),
      );

    // Recover crash-left running rows. A saved occurrence never accepted goes out again with the
    // same ids, destination and saved next run; a stop during that send leaves it for the next start.
    // Meanwhile the task keeps any postponed run it consumed, so the thread does not resume it too;
    // a paused task drops the occurrence and gives the run back.
    yield* Effect.gen(function* () {
      // Immediate deliveries a stop left waiting for their task go out as persisted windows do.
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'queued'`;
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const replays: Array<{ readonly task: ScheduledTask; readonly replay: OccurrenceReplay }> =
        [];
      const recover = Effect.fnUntraced(function* (row: ScheduledTaskRow) {
        const now = yield* localNow;
        const decoded = yield* Effect.result(decodeRow(row));
        if (Result.isSuccess(decoded)) {
          const task = decoded.success;
          const next = savedNextRunAt(task, now);
          const acceptedThreadId = yield* acceptedDispatchThread(row.task_id);
          if (acceptedThreadId !== null) {
            // The pending columns stay, so the watch below follows the turn to its outcome.
            yield* sql`
                  UPDATE scheduled_tasks
                  SET last_run_status = 'succeeded',
                      last_run_error = NULL,
                      next_run_at = ${next},
                      updated_at = ${iso(now)},
                      pending_outcome_schedule_stamp = 'valid',
                      usage_limit_thread_id = NULL,
                      usage_limit_run_id = NULL,
                      run_count = run_count + 1
                  WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                `;
            // Crashed before the normal path bound the task to its first thread.
            if (task.threadId === null && scheduledTaskThreadMode(task) !== "new_thread") {
              yield* bindThread(task, acceptedThreadId);
            }
            return null;
          }
          const [saved] = yield* sql<{
            usage_limit_thread_id: string | null;
            usage_limit_run_id: string | null;
            pending_outcome_thread_id: ThreadId | null;
            pending_outcome_message_id: MessageId | null;
          }>`
                SELECT usage_limit_thread_id, usage_limit_run_id,
                       pending_outcome_thread_id, pending_outcome_message_id
                FROM scheduled_tasks WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
          const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
          // markRunning named the message after the run's start and trigger. Webhook runs have
          // none: their deliveries replay from their own queue.
          const trigger = Option.isNone(startedAt)
            ? undefined
            : (["scheduled", "manual"] as const).find(
                (candidate) =>
                  saved?.pending_outcome_message_id ===
                  `scheduled-task-message:${directRunFireKey(task.id, startedAt.value, candidate)}`,
              );
          // The thread did not show the message, but an accepted command still landed. An
          // unreadable receipt counts as landed, which never sends twice.
          const landed =
            trigger !== undefined &&
            Option.isSome(startedAt) &&
            (yield* sql`
                  SELECT 1 FROM orchestration_command_receipts
                  WHERE status = 'accepted'
                    AND command_id = ${`scheduled-task:${directRunFireKey(task.id, startedAt.value, trigger)}`}
                `.pipe(
              NodeSqliteClient.readOnly,
              Effect.map((receipts) => receipts.length > 0),
              Effect.orElseSucceed(() => true),
            ));
          const claim =
            saved?.usage_limit_thread_id != null && saved.usage_limit_run_id != null
              ? { thread_id: saved.usage_limit_thread_id, run_id: saved.usage_limit_run_id }
              : null;
          // A fixed-time slot the server came back too late for is missed, as if it never
          // started. A manual run or a postponed retry is not a slot, so it still goes out.
          const missed =
            task.enabled &&
            !landed &&
            trigger === "scheduled" &&
            claim === null &&
            Option.isSome(startedAt) &&
            isMissedFixedTimeRun(task.schedule, startedAt.value, now);
          if (
            task.enabled &&
            trigger !== undefined &&
            !landed &&
            !missed &&
            task.lastRunAt !== null &&
            saved?.pending_outcome_thread_id != null
          ) {
            yield* sql`
                  UPDATE scheduled_tasks SET next_run_at = ${next}
                  WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
                `;
            return {
              task,
              replay: {
                startedAtIso: task.lastRunAt,
                trigger,
                threadId: saved.pending_outcome_thread_id,
                claim,
              },
            };
          }
          const handBack: LimitHandBack | undefined =
            claim !== null && !landed && saved?.pending_outcome_message_id != null
              ? {
                  consumed: claim,
                  threadId: saved.pending_outcome_thread_id,
                  messageId: saved.pending_outcome_message_id,
                }
              : undefined;
          const releaseLimit = yield* handsBackLimit(handBack);
          const record = sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = ${missed ? MISSED_RUN_ERROR : "Run was interrupted by a server restart."},
                    thread_id = ${recoveredWebhookThread},
                    next_run_at = ${missed ? missedNext(task, now) : next},
                    updated_at = ${iso(now)},
                    pending_outcome_thread_id = NULL,
                    pending_outcome_message_id = NULL,
                    pending_outcome_schedule_stamp = NULL,
                    usage_limit_attempts = 0,
                    usage_limit_thread_id = NULL,
                    usage_limit_run_id = NULL,
                    run_count = run_count + CASE WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
          // Together: a claim given back while the row stays running would let both the thread and
          // a later resend run the postponed turn.
          yield* sql.withTransaction(
            releaseLimit && handBack !== undefined
              ? Effect.andThen(record, releaseConsumedLimit(handBack))
              : record,
          );
          return null;
        }
        yield* Effect.logWarning("Recovering undecodable schedule task row without rescheduling", {
          taskId: row.task_id,
          cause: decoded.failure,
        });
        yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  pending_outcome_thread_id = NULL,
                  pending_outcome_message_id = NULL,
                  pending_outcome_schedule_stamp = NULL,
                  usage_limit_thread_id = NULL,
                  usage_limit_run_id = NULL,
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
        return null;
      });
      const resend = ({ task, replay }: (typeof replays)[number]) =>
        runTask(task, replay.trigger, undefined, undefined, replay).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : Effect.logWarning("Could not resend an interrupted schedule task run", {
                  taskId: task.id,
                  cause,
                }),
          ),
        );
      // Polls run one at a time. The reservation keeps a new run off the row while it is recovered,
      // and a resend takes the reservation over.
      const recoverAgain = Effect.fnUntraced(function* (
        id: ScheduledTaskId,
        startedAt: string | null,
      ) {
        // A run that reserved and finished since the poll began already took the row.
        if (!startupRetries.has(id)) return null;
        const [row] = (yield* selectAllRows()).filter(
          (candidate) =>
            candidate.task_id === id &&
            candidate.last_run_status === "running" &&
            candidate.last_run_at === startedAt,
        );
        return row === undefined ? null : yield* recover(row);
      });
      // For a new run that holds the reservation. An occurrence still to go out keeps its entry
      // until that run has taken the row, so a run that fails before then leaves it to the poll.
      const settleRecovery = (id: ScheduledTaskId, startedAt: string | null) =>
        recoverAgain(id, startedAt).pipe(
          Effect.tap((occurrence) => {
            if (occurrence !== null) return Effect.void;
            startupRetries.delete(id);
            return Effect.andThen(notifyChanged, watchPendingOutcomes(id));
          }),
          Effect.isSuccess,
        );
      const retryRecovery = (id: ScheduledTaskId, startedAt: string | null) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (!(yield* reserveTask(id))) return;
            const release = unreserveTask(id);
            const recovered = yield* Effect.exit(restore(recoverAgain(id, startedAt)));
            if (Exit.isFailure(recovered)) return yield* release;
            startupRetries.delete(id);
            if (recovered.value === null) yield* release;
            else yield* resend(recovered.value).pipe(Effect.forkIn(serviceScope));
            yield* notifyChanged;
            yield* watchPendingOutcomes(id);
          }),
        );
      for (const row of stuck) {
        const result = yield* Effect.result(recover(row));
        if (Result.isSuccess(result)) {
          if (result.success !== null) replays.push(result.success);
          continue;
        }
        yield* Effect.logWarning("Could not recover interrupted schedule task run", {
          taskId: row.task_id,
          cause: result.failure,
        });
        // A row without a usable id never runs, so nothing waits for its recovery.
        const id = decodeTaskId(row.task_id);
        if (Option.isSome(id))
          startupRetries.set(id.value, {
            retry: retryRecovery(id.value, row.last_run_at),
            settle: settleRecovery(id.value, row.last_run_at),
          });
      }
      yield* notifyChanged;
      // Reserved now, so a manual run cannot take a row whose occurrence is still to go out. The
      // sends wait for startup recovery, which would cancel runs started before it.
      if (replays.length === 0) return;
      const reserved = replays.map(({ task }) => task.id);
      yield* Ref.update(activeRuns, (active) => new Set([...active, ...reserved]));
      const resends = yield* forkParkedFiber(
        Effect.forEach(replays, resend, { concurrency: "unbounded", discard: true }),
      );
      // Each resend releases its own reservation; one that never started (the activation failed)
      // must not keep its task marked busy.
      yield* Fiber.await(resends).pipe(
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit)
            ? Effect.void
            : Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                for (const id of reserved) next.delete(id);
                return next;
              }),
        ),
        Effect.forkIn(serviceScope),
      );
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Older versions could leave a task on without its next run, which never comes due.
    yield* Effect.gen(function* () {
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NULL AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      const now = yield* localNow;
      for (const row of rows) {
        const task = yield* Effect.option(decodeRow(row));
        const next = Option.isSome(task) ? nextRunAfterRun(task.value, now) : null;
        // Webhook tasks and used one-time tasks have none, and a one-time task is not sent late.
        if (next === null || next <= iso(now)) continue;
        yield* sql`UPDATE scheduled_tasks SET next_run_at = ${next} WHERE task_id = ${row.task_id}`;
      }
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not restore missing schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* watchPendingOutcomes();

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input, guard) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const initial = yield* findTask(id, null);
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const threadId = input.threadId === initial?.threadId ? null : (input.threadId ?? null);
      if (threadId !== null && input.threadMode !== "new_thread") {
        yield* requireDestinationThread(threadId, input.projectId, id);
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(
        input.projectId,
        input.workspaceStrategy,
      );
      const origin = yield* readWebhookOrigin;
      const saved = yield* sql
        .withTransaction(
          saveTaskInTx(id, { ...input, threadId, workspaceStrategy }, initial, origin, guard),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );
      if (!saved.enabled) yield* stopGate(id);
      yield* notifyChanged;
      return { task: saved };
    });

    const saveTaskInTx = Effect.fnUntraced(function* (
      id: ScheduledTaskId,
      input: ScheduledTaskUpsertInput,
      initial: ScheduledTask | null,
      origin: WebhookOrigin,
      guard: ((current: ScheduledTask | null) => boolean) | undefined,
    ) {
      const now = yield* localNow;
      const existingTask = yield* findTask(id, origin);
      if (guard !== undefined && !guard(existingTask)) {
        return yield* taskError("You do not have permission to save this task.", { taskId: id });
      }
      if (input.requireExisting === true && existingTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const enabled =
        initial?.enabled === input.enabled && existingTask !== null
          ? existingTask.enabled
          : input.enabled;
      if (enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: id });
      }
      const threadMode = resolveThreadMode(input, existingTask ?? initial);
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== input.projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        enabled && threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged) yield* requireFutureOnce({ enabled, schedule }, now, id);
      const webhook =
        input.schedule.type === "webhook"
          ? yield* Effect.gen(function* () {
              const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
              const token = existing?.token ?? (yield* newWebhookToken);
              const signature = input.schedule.type === "webhook" ? input.schedule.signature : null;
              // A secretRef is a value the user entered for an agent; this
              // save consumes it, so it cannot be used again. A replay of a
              // save that already used it keeps the secret that save stored.
              const replay = input.commandId !== undefined && existing?.secret != null;
              const fromRef =
                signature?.secretRef === undefined
                  ? undefined
                  : yield* secretRequests
                      .consume({ ref: signature.secretRef, projectId: input.projectId })
                      .pipe(
                        Effect.catch((error) =>
                          replay
                            ? Effect.void
                            : Effect.fail(taskError(error.message, { taskId: id })),
                        ),
                      );
              // A ref, when given, is the only source: a plain secret sent
              // alongside it must not replace what a replayed save stored.
              const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
              const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
              const secretChanged =
                signature == null || provided !== undefined || existing === null;
              if (signature != null && secret === null) {
                return yield* taskError("A webhook signature check needs a signing secret.", {
                  taskId: id,
                });
              }
              return { token, secret, secretChanged };
            })
          : { token: null, secret: null, secretChanged: true };
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      const { createdFrom } = existingTask ?? initial ?? input;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled,
        schedule,
        projectId: input.projectId,
        threadId,
        threadMode,
        // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
        sendMode: input.sendMode ?? existingTask?.sendMode ?? "queue",
        workspaceStrategy: input.workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? initial?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        ...(createdFrom === undefined ? {} : { createdFrom }),
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        ...(existingTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
        ...(existingTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
        runCount: existingTask?.runCount ?? 0,
        ...(gateScript == null ? {} : { gateScript }),
      };
      yield* saveTask(
        task,
        input.requireExisting === true,
        input.sendMode,
        scheduleUnchanged ? existingTask.schedule : null,
        threadId === null && input.unbindThread === true ? (existingTask?.threadId ?? null) : null,
        webhook,
      );
      return (yield* findTask(id, origin)) ?? task;
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin,
    ) {
      const existing = yield* findTask(input.id, origin);
      if (existing === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      if (existing.enabled === input.enabled) return { task: existing, changed: false };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)},
              last_run_status = CASE
                WHEN usage_limit_message IS NOT NULL THEN 'failed' ELSE last_run_status
              END,
              last_run_error = CASE
                WHEN usage_limit_message IS NOT NULL THEN usage_limit_message ELSE last_run_error
              END,
              usage_limit_message = NULL,
              usage_limit_attempts = 0,
              usage_limit_thread_id = CASE
                WHEN last_run_status = 'running' THEN usage_limit_thread_id ELSE NULL
              END,
              usage_limit_run_id = CASE
                WHEN last_run_status = 'running' THEN usage_limit_run_id ELSE NULL
              END,
              pending_outcome_schedule_stamp = NULL
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      const { usageLimitDeferral, ...rest } = existing;
      return {
        task: {
          ...rest,
          enabled: input.enabled,
          nextRunAt: next,
          updatedAt: iso(now),
          ...(usageLimitDeferral === undefined
            ? {}
            : { lastRunStatus: "failed" as const, lastRunError: usageLimitDeferral.message }),
        },
        changed: true,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const result = yield* sql
        .withTransaction(setEnabledInTx(input, origin))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (!result.task.enabled) yield* stopGate(input.id);
      if (result.changed) yield* notifyChanged;
      return { task: result.task };
    });

    const cancelUsageLimitRetry: ScheduledTaskService["Service"]["cancelUsageLimitRetry"] =
      Effect.fn("ScheduledTaskService.cancelUsageLimitRetry")(function* (input) {
        const existing = yield* loadTask(input.id);
        if (existing.usageLimitDeferral === undefined) {
          return yield* taskError("This task is not waiting for a usage limit to lift.", {
            taskId: input.id,
          });
        }
        const now = yield* localNow;
        const next = nextRunAt(existing, now);
        const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET next_run_at = ${next},
              updated_at = ${iso(now)},
              last_run_status = 'failed',
              last_run_error = usage_limit_message,
              usage_limit_message = NULL,
              usage_limit_attempts = 0,
              usage_limit_thread_id = NULL,
              usage_limit_run_id = NULL
          WHERE task_id = ${input.id} AND usage_limit_message IS NOT NULL
          RETURNING task_id
        `.pipe(
          Effect.mapError((cause) =>
            taskError("Could not cancel the postponed run.", { taskId: input.id, cause }),
          ),
        );
        if (updated.length === 0) {
          return yield* taskError("This task is no longer waiting for a usage limit to lift.", {
            taskId: input.id,
          });
        }
        yield* notifyChanged;
        return { task: yield* loadTask(input.id) };
      });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      deleteRow(input.id).pipe(
        Effect.andThen(stopGate(input.id)),
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const { removed, cancelled } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            const removed = yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
            // A task whose run opened this thread stays, but its outcome watch cannot read a
            // deleted thread. The deletion cancelled the run, so record that here.
            const cancelled = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_error = CASE last_run_status
                  WHEN 'succeeded' THEN ${UNSUCCESSFUL_RUN_ERRORS.cancelled} ELSE last_run_error END,
                last_run_status = 'failed', last_run_queued = 0,
                next_run_at = CASE WHEN ${awaitsPreparationRetry} THEN NULL ELSE next_run_at END,
                pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL,
                pending_outcome_schedule_stamp = NULL, usage_limit_attempts = 0
            WHERE pending_outcome_thread_id = ${threadId}
            RETURNING task_id
          `;
            return { removed, cancelled };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(
        removed,
        ({ task_id }) => stopGate(task_id).pipe(Effect.andThen(forgetWebhookTask(task_id))),
        { discard: true },
      );
      if (removed.length > 0 || cancelled.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual").pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome });
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          dispatchFailed
            ? runOutcome("failed").pipe(
                Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                Effect.andThen(releaseFailedDelivery(deliveryId)),
              )
            : runOutcome("started"),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            // A server stop is not a failed start: the persisted window resumes on the next start.
            if (Cause.hasInterruptsOnly(cause)) {
              const pending =
                yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${deliveryId}`;
              if (pending.length > 0) return false;
            }
            const started = yield* Ref.get(dispatched);
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
              ),
            );
            if (claimed.length === 0) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          // A delivery handled without a start, such as one skipped, leaves its row behind. A
          // stop is not handled: the row stays for the next start to send.
          const unqueue = sql`DELETE FROM scheduled_task_webhook_pending
            WHERE delivery_id = ${deliveryId} AND state = 'queued'`.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not clear a handled webhook delivery", { cause }),
            ),
          );
          yield* Effect.uninterruptibleMask((restore) =>
            Effect.flatMap(
              restore(runWebhookDelivery(task, deliveryId, rendered.prompt)),
              (handled) => (handled ? unqueue : Effect.void),
            ),
          ).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            Effect.withSpan("ScheduledTaskService.deliverImmediateWebhook"),
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks")(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
                `.pipe(NodeSqliteClient.readOnly);
                if (receipt !== undefined) {
                  const threadId = receipt.aggregate_id;
                  const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                  const [recorded] = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return [];
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      const latest = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId},
                          -- The delivery ran under a webhook trigger; after a trigger change its
                          -- usage limit must not replace the new schedule's next run.
                          pending_outcome_schedule_stamp = CASE
                            WHEN json_extract(schedule_json, '$.type') = 'webhook' THEN 'valid' ELSE NULL
                          END,
                          usage_limit_thread_id = NULL, usage_limit_run_id = NULL
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      return latest;
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== undefined) {
                    yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
                  }
                  continue;
                }
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    return ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      cancelUsageLimitRetry,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
