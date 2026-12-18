import {
  isSecretReference,
  type MilestoneEvent,
  type ServerSettingsError,
  type ThreadId,
  WEBHOOK_NOTIFICATION_SWITCHES,
  WebhookNotificationError,
  type WebhookNotificationEvent,
  type WebhookNotificationLevel,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";

// Notices for one thread within this window go out as one POST.
const COALESCE_WINDOW = "10 seconds";
const REQUEST_TIMEOUT = "10 seconds";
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
  readonly requestId?: string | undefined;
}

/** `disabled`: the event's switch is off. `not-configured`: no webhook URL is set. */
export type WebhookNotifyOutcome = "queued" | "disabled" | "not-configured";

export class WebhookNotifications extends Context.Service<
  WebhookNotifications,
  {
    readonly notify: (
      notice: WebhookNotice,
    ) => Effect.Effect<WebhookNotifyOutcome, ServerSettingsError>;
    /** Sends a fixed message now, whatever the event switches say. */
    readonly sendTest: () => Effect.Effect<void, WebhookNotificationError | ServerSettingsError>;
    /** Queues the notice a milestone calls for, or withdraws one it makes moot. */
    readonly handle: (milestone: MilestoneEvent) => Effect.Effect<void>;
  }
>()("t3/notifications/WebhookNotifications") {}

const clip = (text: string, length: number) =>
  text.length <= length ? text : `${text.slice(0, length - 1)}…`;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const resolver = yield* SecretResolver.SecretResolver;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const hub = yield* MilestoneHub.MilestoneHub;
  const transport = yield* McpWebhookTransport.WebhookTransport;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Scope.Scope;
  const pending = new Map<string, Array<WebhookNotice>>();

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

  // The URL is read and checked at each send, so a changed or removed one applies at once. No
  // failure keeps its cause: an HTTP client error carries the request, and with it the URL.
  const post = Effect.fn("WebhookNotifications.post")(function* (body: Record<string, unknown>) {
    const source = (yield* settings.getSettings).webhookNotifications.url;
    if (source === "") return yield* new WebhookNotificationError({ reason: "not-configured" });
    if (isSecretReference(source)) yield* resolver.invalidate([source]);
    const raw = yield* requireSettingsSecret(resolver, source).pipe(
      Effect.mapError(() => new WebhookNotificationError({ reason: "unreadable-url" })),
    );
    const url = URL.canParse(raw.trim()) ? new URL(raw.trim()) : null;
    if (
      url === null ||
      !(url.protocol === "https:" || (url.protocol === "http:" && transport.allowsPlaintext(url)))
    ) {
      return yield* new WebhookNotificationError({ reason: "invalid-url" });
    }
    yield* transport
      .check(url)
      .pipe(Effect.mapError(() => new WebhookNotificationError({ reason: "private-address" })));
    const response = yield* http
      .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(() => new WebhookNotificationError({ reason: "unreachable" })),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* new WebhookNotificationError({ reason: "rejected", status: response.status });
    }
  });

  const payload = Effect.fn("WebhookNotifications.payload")(function* (
    notices: ReadonlyArray<WebhookNotice>,
  ) {
    const [lead, ...rest] = notices.toSorted((a, b) => PRIORITY[a.event] - PRIORITY[b.event]);
    const thread = yield* threadTitle(lead!.threadId);
    const title = clip(lead!.title, MAX_TITLE_LENGTH);
    const message = clip(
      rest.length === 0
        ? lead!.message
        : `${lead!.message}\n(+${rest.length} more ${rest.length === 1 ? "update" : "updates"} in this thread)`,
      MAX_MESSAGE_LENGTH,
    );
    return {
      value1: title,
      value2: message,
      value3: thread,
      title,
      message,
      level: lead!.level,
      event: lead!.event,
      thread,
      threadId: lead!.threadId,
      environment: (yield* environment.getDescriptor).label,
      count: notices.length,
      occurredAt: DateTime.formatIso(yield* DateTime.now),
    };
  });

  const flush = Effect.fn("WebhookNotifications.flush")(function* (key: string) {
    const notices = pending.get(key) ?? [];
    pending.delete(key);
    if (notices.length === 0) return;
    yield* post(yield* payload(notices)).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Webhook notification was not delivered.", {
          reason: error._tag === "WebhookNotificationError" ? error.reason : "settings",
        }),
      ),
    );
  });

  const enqueue = Effect.fnUntraced(function* (notice: WebhookNotice) {
    const key = notice.threadId ?? "";
    const queued = pending.get(key);
    if (queued !== undefined) {
      queued.push(notice);
      return;
    }
    pending.set(key, [notice]);
    yield* Effect.sleep(COALESCE_WINDOW).pipe(Effect.andThen(flush(key)), Effect.forkIn(scope));
  });

  const notify = Effect.fn("WebhookNotifications.notify")(function* (notice: WebhookNotice) {
    const outcome = yield* admit(notice.event);
    if (outcome === "queued") yield* enqueue(notice);
    return outcome;
  });

  const withdraw = (threadId: ThreadId, requestId: string) => {
    const queued = pending.get(threadId);
    if (queued === undefined) return;
    pending.set(
      threadId,
      queued.filter((notice) => notice.requestId !== requestId),
    );
  };

  /** The notice a milestone calls for, given its thread's title. */
  const noticeOf = (milestone: MilestoneEvent) => {
    if (milestone.isSubagentChild || milestone.threadId === null) return null;
    const threadId = milestone.threadId;
    switch (milestone.type) {
      case "thread.run_settled": {
        // A child's result goes to the thread that started it, not to the person.
        if (milestone.parentThreadId !== null) return null;
        if (milestone.outcome !== "completed" && milestone.outcome !== "failed") return null;
        const failed = milestone.outcome === "failed";
        return {
          event: failed ? ("failure" as const) : ("completion" as const),
          build: (title: string): WebhookNotice => ({
            event: failed ? "failure" : "completion",
            level: failed ? "error" : "info",
            title: failed ? "Turn failed" : "Turn finished",
            message: failed ? `${title} stopped with an error.` : `${title} finished its turn.`,
            threadId,
          }),
        };
      }
      case "thread.needs_input": {
        const approval = milestone.kind === "approval";
        return {
          event: approval ? ("approval" as const) : ("input" as const),
          build: (title: string): WebhookNotice => ({
            event: approval ? "approval" : "input",
            level: "warning",
            title: approval ? "Approval needed" : "Question waiting",
            message: approval
              ? `${title} is waiting for your approval.`
              : `${title} has a question for you.`,
            threadId,
            requestId: milestone.requestId,
          }),
        };
      }
      default:
        return null;
    }
  };

  // Runs per milestone under the subscription; it reads settings and at most one shell row.
  const handle = Effect.fnUntraced(
    function* (milestone: MilestoneEvent) {
      if (milestone.type === "thread.input_resolved" && milestone.threadId !== null) {
        withdraw(milestone.threadId, milestone.requestId);
        return;
      }
      const notice = noticeOf(milestone);
      if (notice === null || (yield* admit(notice.event)) !== "queued") return;
      yield* enqueue(notice.build((yield* threadTitle(milestone.threadId)) || "A thread"));
    },
    (effect) => Effect.ignore(effect),
  );

  yield* forkParked(
    hub.subscribe().pipe(Effect.flatMap((milestones) => Stream.runForEach(milestones, handle))),
  );

  return WebhookNotifications.of({
    notify,
    handle,
    sendTest: Effect.fn("WebhookNotifications.sendTest")(function* () {
      const thread = "";
      yield* post({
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
      });
    }),
  });
});

/** Sends through the `HttpClient` and `WebhookTransport` it is given: `McpWebhookTransport.layer` in the server. */
export const layer = Layer.effect(WebhookNotifications, make);
