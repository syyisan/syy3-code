import {
  isListedThreadLineage,
  isSecretReference,
  type MilestoneEvent,
  type RuntimeRequestId,
  type ServerSettingsError,
  type SettingsSecretValue,
  type ThreadId,
  WEBHOOK_NOTIFICATION_SWITCHES,
  WebhookNotificationError,
  type WebhookNotificationEvent,
  type WebhookNotificationLevel,
} from "@t3tools/contracts";
import { subagentUserWait } from "@t3tools/shared/agentAwareness";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { findTopLevelThread } from "../relay/topLevelThread.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SECRET_REDACTED } from "../settingsSecrets.ts";
import { forkParked } from "../serverActivation.ts";

// Notices for one thread within this window go out as one POST.
const COALESCE_WINDOW = "10 seconds";
const REQUEST_TIMEOUT = "10 seconds";
// Desktop kills a backend 5 seconds after asking it to stop.
const SHUTDOWN_FLUSH_LIMIT = "2 seconds";
const MAX_CONCURRENT_SENDS = 4;
const MAX_PENDING_PER_THREAD = 20;
// `syy3_notify_user` calls accepted in one window, from one thread and from the whole environment.
const NOTIFY_WINDOW = Duration.minutes(10);
const MAX_NOTIFY_PER_THREAD = 5;
const MAX_NOTIFY = 30;
const MAX_TITLE_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 2_000;

/** Lower sorts first: the notice a coalesced POST leads with. */
const PRIORITY: Record<WebhookNotificationEvent, number> = {
  failure: 0,
  approval: 1,
  input: 2,
  agent: 3,
  completion: 4,
};

export interface WebhookNotice {
  readonly event: WebhookNotificationEvent;
  readonly level: WebhookNotificationLevel;
  readonly title: string;
  readonly message: string;
  readonly threadId: ThreadId | null;
  /** The question or approval this notice is about; answered before sending, it is dropped. */
  readonly request?: { readonly threadId: ThreadId; readonly id: RuntimeRequestId } | undefined;
}

/** `disabled`: the event's switch is off. `not-configured`: no webhook URL is set. */
export type WebhookNotifyOutcome = "queued" | "disabled" | "not-configured" | "rate-limited";

export class WebhookNotifications extends Context.Service<
  WebhookNotifications,
  {
    /** For agents: each call counts against a rate limit. */
    readonly notify: (
      notice: WebhookNotice,
    ) => Effect.Effect<WebhookNotifyOutcome, ServerSettingsError>;
    /** Sends a fixed message now, whatever the event switches say. */
    readonly sendTest: () => Effect.Effect<void, WebhookNotificationError | ServerSettingsError>;
    /** Refuses a URL a send would refuse, so it is never saved. An echoed redacted one passes. */
    readonly checkUrl: (
      value: SettingsSecretValue,
    ) => Effect.Effect<void, WebhookNotificationError>;
    /** Queues the notice a milestone calls for. */
    readonly handle: (milestone: MilestoneEvent) => Effect.Effect<void>;
  }
>()("t3/notifications/WebhookNotifications") {}

type ThreadMilestone = Extract<
  MilestoneEvent,
  { readonly type: "thread.run_settled" | "thread.needs_input" }
>;

const NOTICE = {
  completion: (title) => ({
    level: "info",
    title: "Turn finished",
    message: `${title} finished its turn.`,
  }),
  failure: (title) => ({
    level: "error",
    title: "Turn failed",
    message: `${title} stopped with an error.`,
  }),
  approval: (title) => ({
    level: "warning",
    title: "Approval needed",
    message: `${title} is waiting for your approval.`,
  }),
  input: (title) => ({
    level: "warning",
    title: "Question waiting",
    message: `${title} has a question for you.`,
  }),
} satisfies Record<
  Exclude<WebhookNotificationEvent, "agent">,
  (title: string) => Pick<WebhookNotice, "level" | "title" | "message">
>;

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const hub = yield* MilestoneHub.MilestoneHub;
  const transport = yield* McpWebhookTransport.WebhookTransport;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const sends = yield* Semaphore.make(MAX_CONCURRENT_SENDS);
  // Outlives this layer's own fibers, so shutdown can flush before the timers are interrupted.
  const timers = yield* Scope.make();
  const pending = new Map<string, Array<WebhookNotice>>();
  let accepted: ReadonlyArray<{ readonly threadId: ThreadId | null; readonly at: number }> = [];

  const admit = Effect.fn("WebhookNotifications.admit")(function* (
    event: WebhookNotificationEvent,
  ) {
    const current = (yield* settings.getSettings).webhookNotifications;
    if (!current[WEBHOOK_NOTIFICATION_SWITCHES[event]]) return "disabled" as const;
    if (current.url === "") return "not-configured" as const;
    return "queued" as const;
  });

  const threadTitle = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed("")
      : projections.getThreadShell(threadId).pipe(
          Effect.map((shell) => shell?.title ?? ""),
          Effect.orElseSucceed(() => ""),
        );

  // No failure here keeps its cause: it could carry the URL.
  const destination = Effect.fn("WebhookNotifications.destination")(function* (
    source: SettingsSecretValue,
  ) {
    if (isSecretReference(source)) yield* resolver.invalidate([source]);
    const raw = yield* requireSettingsSecret(resolver, source).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- the cause could carry the webhook URL
      Effect.mapError(() => new WebhookNotificationError({ reason: "unreadable-url" })),
    );
    const url = URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
    if (url?.protocol !== "https:") {
      return yield* new WebhookNotificationError({ reason: "invalid-url" });
    }
    yield* transport.check(url).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- the cause could carry the webhook URL
      Effect.mapError(() => new WebhookNotificationError({ reason: "private-address" })),
    );
    return url;
  });

  const configuredUrl = settings.getSettings.pipe(
    Effect.map((current) => current.webhookNotifications.url),
    Effect.filterOrFail(
      (url) => url !== "",
      () => new WebhookNotificationError({ reason: "not-configured" }),
    ),
  );

  // Checking an address can take seconds. One replaced meanwhile is checked once more, and nothing
  // goes to an address that is no longer the configured one. `body` runs last; null sends nothing.
  const send = Effect.fn("WebhookNotifications.send")(function* (
    body: Effect.Effect<Record<string, unknown> | null, ServerSettingsError>,
  ) {
    let source = yield* configuredUrl;
    let url = yield* destination(source);
    const latest = yield* configuredUrl;
    if (!Equal.equals(latest, source)) {
      source = latest;
      url = yield* destination(source);
    }
    const content = yield* body;
    if (content === null) return;
    if (!Equal.equals(yield* configuredUrl, source)) {
      return yield* new WebhookNotificationError({ reason: "not-configured" });
    }
    // The scope ends once the status is read, so a receiver that stalls its body holds no socket.
    const status = yield* http
      .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(content)))
      .pipe(
        Effect.map((response) => response.status),
        Effect.scoped,
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // oxlint-disable-next-line t3code/require-error-cause -- the cause could carry the webhook URL
        Effect.mapError(() => new WebhookNotificationError({ reason: "unreachable" })),
      );
    if (status < 200 || status >= 300) {
      return yield* new WebhookNotificationError({ reason: "rejected", status });
    }
  }, sends.withPermits(1));

  const stillWaiting = (request: WebhookNotice["request"]) =>
    request === undefined
      ? Effect.succeed(true)
      : projections.getRuntimeRequest(request.threadId, request.id).pipe(
          Effect.map((current) => current?.status === "pending"),
          Effect.orElseSucceed(() => false),
        );

  /** Takes a thread's batch as it is sent, less what was answered or switched off meanwhile. */
  const takePayload = Effect.fn("WebhookNotifications.takePayload")(function* (key: string) {
    const taken = pending.get(key) ?? [];
    pending.delete(key);
    const thread = yield* threadTitle(taken[0]?.threadId ?? null);
    const { label } = yield* environment.getDescriptor;
    const waiting = yield* Effect.filter(taken, (notice) => stillWaiting(notice.request));
    const current = (yield* settings.getSettings).webhookNotifications;
    const notices = waiting
      .filter((notice) => current[WEBHOOK_NOTIFICATION_SWITCHES[notice.event]])
      .toSorted((a, b) => PRIORITY[a.event] - PRIORITY[b.event]);
    const [lead, ...rest] = notices;
    if (lead === undefined) return null;
    const title = clip(lead.title, MAX_TITLE_LENGTH);
    const message = clip(
      rest.length === 0
        ? lead.message
        : `${lead.message}\n(+${rest.length} more ${rest.length === 1 ? "update" : "updates"} in this thread)`,
      MAX_MESSAGE_LENGTH,
    );
    return {
      value1: title,
      value2: message,
      value3: thread,
      title,
      message,
      level: lead.level,
      event: lead.event,
      thread,
      threadId: lead.threadId,
      environment: label,
      count: notices.length,
      occurredAt: DateTime.formatIso(yield* DateTime.now),
    };
  });

  const flush = Effect.fn("WebhookNotifications.flush")(function* (key: string) {
    const batch = pending.get(key);
    if (batch === undefined) return;
    yield* send(takePayload(key)).pipe(
      Effect.catch((error) => {
        // Refused before it was taken. A batch queued since has its own timer.
        if (pending.get(key) === batch) pending.delete(key);
        return Effect.logWarning("Webhook notification was not delivered.", {
          reason: error._tag === "WebhookNotificationError" ? error.reason : "settings",
        });
      }),
    );
  });

  const enqueue = Effect.fnUntraced(function* (notice: WebhookNotice) {
    const key = notice.threadId ?? "";
    const queued = pending.get(key);
    if (queued !== undefined) {
      queued.push(notice);
      if (queued.length > MAX_PENDING_PER_THREAD) {
        const leastUrgent = queued.reduce((least, next) =>
          PRIORITY[next.event] >= PRIORITY[least.event] ? next : least,
        );
        queued.splice(queued.indexOf(leastUrgent), 1);
      }
      return;
    }
    pending.set(key, [notice]);
    yield* Effect.sleep(COALESCE_WINDOW).pipe(Effect.andThen(flush(key)), Effect.forkIn(timers));
  });

  const notify = Effect.fn("WebhookNotifications.notify")(function* (notice: WebhookNotice) {
    const outcome = yield* admit(notice.event);
    if (outcome !== "queued") return outcome;
    const now = yield* Clock.currentTimeMillis;
    accepted = accepted.filter(({ at }) => now - at < Duration.toMillis(NOTIFY_WINDOW));
    if (
      accepted.length >= MAX_NOTIFY ||
      accepted.filter(({ threadId }) => threadId === notice.threadId).length >=
        MAX_NOTIFY_PER_THREAD
    ) {
      return "rate-limited" as const;
    }
    accepted = [...accepted, { threadId: notice.threadId, at: now }];
    yield* enqueue(notice);
    return outcome;
  });

  const unreadableThreadIds = new Set<ThreadId>();
  // Every later milestone of a damaged thread fails the same way, so only the first is logged.
  const skipUnreadable = (threadId: ThreadId) =>
    Effect.suspend(() => {
      if (unreadableThreadIds.has(threadId)) return Effect.succeed(null);
      unreadableThreadIds.add(threadId);
      return Effect.logWarning("Skipped notifications for a thread that could not be read.", {
        threadId,
      }).pipe(Effect.as(null));
    });

  const readThread = (threadId: ThreadId) =>
    projections.getAgentAwarenessSnapshot(threadId).pipe(
      Effect.map(({ threads }) => threads[0] ?? null),
      Effect.catchIf(ProjectionStore.isUnreadableProjectionRow, () => skipUnreadable(threadId)),
    );

  /**
   * The listed thread a milestone is told about, by mobile awareness's rules: a fork speaks for
   * itself, a subagent only through the thread above it and only for what its coordinator cannot
   * answer, and a side chat or workflow step not at all.
   */
  const subjectOf = Effect.fnUntraced(function* (milestone: ThreadMilestone) {
    const thread = milestone.threadId === null ? null : yield* readThread(milestone.threadId);
    if (thread === null || thread.archivedAt !== null) return null;
    if (isListedThreadLineage(thread.lineage)) {
      // A linked environment's task reports its outcome through its parent there.
      return milestone.type === "thread.run_settled" && thread.delegatedFrom != null
        ? null
        : thread;
    }
    if (milestone.type === "thread.run_settled") return null;
    const request = yield* projections
      .getRuntimeRequest(thread.id, milestone.requestId)
      .pipe(
        Effect.catchIf(ProjectionStore.isUnreadableProjectionRow, () => skipUnreadable(thread.id)),
      );
    if (
      request?.status !== "pending" ||
      // The id tells this request from a background wait marked on the same thread.
      subagentUserWait({
        ...thread,
        pendingRuntimeRequest: {
          id: request.id,
          kind: request.kind,
          createdAt: request.createdAt,
          blocking: true,
        },
      })?.id !== request.id
    ) {
      return null;
    }
    const top = yield* findTopLevelThread(thread, readThread);
    return top !== null && top.archivedAt === null && isListedThreadLineage(top.lineage)
      ? top
      : null;
  });

  const eventOf = (milestone: ThreadMilestone) => {
    if (milestone.type === "thread.needs_input") {
      return milestone.kind === "approval" ? "approval" : "input";
    }
    if (milestone.outcome === "completed") return "completion";
    return milestone.outcome === "failed" ? "failure" : null;
  };

  // Runs per milestone under the subscription; a switched-off event reads only settings.
  const handle = Effect.fnUntraced(
    function* (milestone: MilestoneEvent) {
      if (milestone.type !== "thread.run_settled" && milestone.type !== "thread.needs_input") {
        return;
      }
      const event = eventOf(milestone);
      if (event === null || (yield* admit(event)) !== "queued") return;
      const subject = yield* subjectOf(milestone).pipe(
        Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        Effect.catch((error) =>
          Effect.logWarning("Could not read the webhook notification subject.", {
            threadId: milestone.threadId,
            reason: error._tag,
          }).pipe(Effect.as(null)),
        ),
      );
      if (subject === null) return;
      yield* enqueue({
        event,
        ...NOTICE[event](subject.title),
        threadId: subject.id,
        ...(milestone.type === "thread.needs_input" && milestone.threadId !== null
          ? { request: { threadId: milestone.threadId, id: milestone.requestId } }
          : {}),
      });
    },
    (effect) => Effect.ignore(effect),
  );

  // Registered before the subscription, so it runs after that stops adding notices.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(Array.from(pending.keys()), flush, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(
      // Every permit free means every send under way has ended.
      Effect.andThen(sends.withPermits(MAX_CONCURRENT_SENDS)(Effect.void)),
      Effect.timeoutOption(SHUTDOWN_FLUSH_LIMIT),
      Effect.ensuring(Scope.close(timers, Exit.void)),
    ),
  );

  yield* forkParked(
    hub.subscribe().pipe(Effect.flatMap((milestones) => Stream.runForEach(milestones, handle))),
  );

  return WebhookNotifications.of({
    notify,
    handle,
    checkUrl: Effect.fn("WebhookNotifications.checkUrl")(function* (value: SettingsSecretValue) {
      if (value !== "" && value !== SECRET_REDACTED) yield* destination(value);
    }),
    sendTest: Effect.fn("WebhookNotifications.sendTest")(function* () {
      const thread = "";
      const body = {
        value1: "Test notification",
        value2: "Webhook notifications from this environment reach this address.",
        value3: thread,
        title: "Test notification",
        message: "Webhook notifications from this environment reach this address.",
        level: "info",
        event: "test",
        thread,
        threadId: null,
        environment: (yield* environment.getDescriptor).label,
        count: 1,
        occurredAt: DateTime.formatIso(yield* DateTime.now),
      };
      yield* send(Effect.succeed(body));
    }),
  });
});

/** Sends through the `HttpClient` and `WebhookTransport` it is given: the server gives it `McpWebhookTransport.layerPublicOnly`. */
export const layer = Layer.effect(WebhookNotifications, make);
