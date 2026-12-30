import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type MilestoneEvent,
  MilestoneId,
  RunId,
  RuntimeRequestId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import * as MilestoneHub from "../milestones/MilestoneHub.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as WebhookNotifications from "./WebhookNotifications.ts";

const HOOK_URL = "https://hooks.example.test/notify/secret-token";
const threadId = ThreadId.make("thread-1");
const decodeNumber = Schema.decodeUnknownEffect(Schema.Number);

const makeHarness = (
  options: {
    readonly url?: string;
    readonly switches?: Partial<ServerSettings["webhookNotifications"]>;
    readonly status?: number;
    readonly allowsPlaintext?: boolean;
    /** Runs while a send checks its address. */
    readonly onCheck?: () => void;
    readonly respond?: Effect.Effect<void>;
    readonly unreadable?: ReadonlyArray<ThreadId>;
    readonly databaseFailed?: ThreadId;
  } = {},
) => {
  const sent: Array<{
    readonly url: string;
    readonly body: Record<string, unknown>;
    readonly signal: AbortSignal;
  }> = [];
  const state = {
    webhookNotifications: {
      ...DEFAULT_SERVER_SETTINGS.webhookNotifications,
      url: options.url ?? HOOK_URL,
      ...options.switches,
    } as ServerSettings["webhookNotifications"],
  };
  const answered = new Set<string>();
  const threads = new Map<ThreadId, { readonly title: string }>();
  const addThread = (id: string, title: string, fields: object = {}) => {
    threads.set(ThreadId.make(id), {
      id: ThreadId.make(id),
      title,
      archivedAt: null,
      activityRunStatus: "running",
      creationSource: "mcp",
      pendingRuntimeRequest: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      ...fields,
    } as never);
    return ThreadId.make(id);
  };
  addThread(threadId, "Fix login");
  const layer = WebhookNotifications.layer.pipe(
    Layer.provide([
      MilestoneHub.layer,
      Layer.mock(ServerSettingsModule.ServerSettingsService)({
        getSettings: Effect.sync(() => ({ ...DEFAULT_SERVER_SETTINGS, ...state })),
      }),
      Layer.mock(SecretResolver.SecretResolver)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make("environment-1"),
          label: "Studio Mac",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0-test",
          capabilities: { repositoryIdentity: false },
        }),
      }),
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: (id) => Effect.sync(() => (threads.get(id) ?? null) as never),
        getAgentAwarenessSnapshot: (id) => {
          if (id !== undefined && id === options.databaseFailed) {
            return Effect.fail(
              new ProjectionStore.ProjectionStoreReadError({
                threadId: id,
                cause: new Error("disk I/O error"),
              }),
            );
          }
          if (id !== undefined && options.unreadable?.includes(id)) {
            return decodeNumber("malformed").pipe(
              Effect.mapError(
                (cause) => new ProjectionStore.ProjectionStoreReadError({ threadId: id, cause }),
              ),
              Effect.as({ snapshotSequence: 0, threads: [] }),
            );
          }
          return Effect.sync(
            () =>
              ({
                snapshotSequence: 0,
                threads: id ? [threads.get(id)].flatMap((t) => t ?? []) : [],
              }) as never,
          );
        },
        getRuntimeRequest: (_threadId, id) =>
          Effect.sync(
            () =>
              ({
                id,
                kind: id.startsWith("question") ? "user_input" : "command",
                status: answered.has(id) ? "resolved" : "pending",
              }) as never,
          ),
      }),
      Layer.succeed(McpWebhookTransport.WebhookTransport, {
        check: (url) =>
          url.hostname === "internal.example.test"
            ? Effect.fail(new McpWebhookTransport.WebhookAddressRejected({ message: "private" }))
            : Effect.sync(() => options.onCheck?.()),
        allowsPlaintext: () => options.allowsPlaintext ?? false,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, _url, signal) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            sent.push({ url: request.url, body: JSON.parse(body), signal });
          }).pipe(
            Effect.andThen(options.respond ?? Effect.void),
            Effect.map(() =>
              HttpClientResponse.fromWeb(
                request,
                new Response(null, { status: options.status ?? 200 }),
              ),
            ),
          ),
        ),
      ),
    ]),
  );
  return { sent, state, answered, addThread, layer };
};

const envelope = (id: string) => ({
  id: MilestoneId.make(id),
  occurredAt: "2026-12-19T00:00:00.000Z",
  projectId: null,
  threadId,
  parentThreadId: null,
  actor: { type: "agent" as const },
  isSubagentChild: false,
});

const settled = (
  outcome: "completed" | "failed",
  overrides: { readonly threadId?: ThreadId } = {},
): MilestoneEvent => ({
  ...envelope(`settled-${outcome}`),
  type: "thread.run_settled",
  runId: RunId.make("run-1"),
  outcome,
  ...overrides,
});

const needsInput = (
  kind: "approval" | "user_input",
  requestId: string,
  overrides: { readonly threadId?: ThreadId } = {},
): MilestoneEvent => ({
  ...envelope(`needs-${requestId}`),
  type: "thread.needs_input",
  requestId: RuntimeRequestId.make(requestId),
  kind,
  ...overrides,
});

const agentNotice = (id: ThreadId = threadId): WebhookNotifications.WebhookNotice => ({
  event: "agent",
  level: "info",
  title: "Deploy finished",
  message: "All green.",
  threadId: id,
});

it.effect("sends a thread's notices in one window as one POST led by the most urgent", () => {
  const { sent, layer } = makeHarness({ switches: { notifyOnCompletion: true } });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    yield* notifications.handle(settled("completed"));
    yield* notifications.handle(needsInput("approval", "request-1"));
    assert.deepEqual(sent, []);

    yield* TestClock.adjust("10 seconds");

    assert.strictEqual(sent.length, 1);
    assert.strictEqual(sent[0]!.url, HOOK_URL);
    assert.deepInclude(sent[0]!.body, {
      value1: "Approval needed",
      value2: "Fix login is waiting for your approval.\n(+1 more update in this thread)",
      value3: "Fix login",
      title: "Approval needed",
      level: "warning",
      event: "approval",
      thread: "Fix login",
      threadId,
      environment: "Studio Mac",
      count: 2,
    });
  }).pipe(Effect.provide(layer));
});

it.effect("drops what was answered or switched off while the address was being checked", () => {
  const { sent, state, answered, layer } = makeHarness({
    switches: { notifyOnCompletion: true },
    onCheck: () => {
      answered.add("request-1");
      state.webhookNotifications = { ...state.webhookNotifications, notifyOnCompletion: false };
    },
  });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    yield* notifications.handle(needsInput("approval", "request-1"));
    yield* notifications.handle(settled("completed"));
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(sent, []);

    assert.strictEqual(
      yield* notifications.notify({ ...agentNotice(), event: "completion" }),
      "disabled",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("never posts to an address replaced or removed while it was being checked", () =>
  Effect.gen(function* () {
    const next = "https://next.example.test/notify/secret-token";
    const last = "https://last.example.test/notify/secret-token";
    const refused = "https://internal.example.test/notify/secret-token";
    // Labels, so a failure never prints an address.
    const label = (url: string) => (url === next ? "new" : url === HOOK_URL ? "old" : "other");
    for (const [name, edits, expected] of [
      ["removed", [""], []],
      ["replaced", [next], ["new"]],
      ["replaced by a private address", [refused], []],
      ["replaced twice", [next, last], []],
    ] as const) {
      const pendingEdits: Array<string> = [...edits];
      const { sent, state, layer } = makeHarness({
        onCheck: () => {
          const url = pendingEdits.shift();
          if (url !== undefined)
            state.webhookNotifications = { ...state.webhookNotifications, url };
        },
      });
      yield* Effect.gen(function* () {
        const notifications = yield* WebhookNotifications.WebhookNotifications;
        yield* notifications.handle(settled("failed"));
        yield* TestClock.adjust("10 seconds");
      }).pipe(Effect.provide(layer));
      assert.deepEqual(
        sent.map(({ url }) => label(url)),
        [...expected],
        name,
      );
    }
  }),
);

it.effect("follows mobile's rules for forks, side chats and subagents", () => {
  const { sent, addThread, layer } = makeHarness({ switches: { notifyOnCompletion: true } });
  const child = (parent: ThreadId, lineage: object) => ({
    lineage: {
      parentThreadId: parent,
      relationshipToParent: "fork",
      rootThreadId: threadId,
      ...lineage,
    },
  });
  const fork = addThread("fork", "Try another way", child(threadId, {}));
  const sideChat = addThread("side", "Quick question", child(threadId, { sideChat: true }));
  const subagent = addThread(
    "subagent",
    "Run tests",
    child(sideChat, { relationshipToParent: "subagent" }),
  );
  const step = addThread("step", "Workflow step", child(threadId, { workflowStep: true }));
  const linked = addThread("linked", "Linked task", { delegatedFrom: {} });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    yield* notifications.handle(settled("completed", { threadId: fork }));
    for (const id of [sideChat, subagent, step, linked]) {
      yield* notifications.handle(settled("failed", { threadId: id }));
    }
    yield* notifications.handle(needsInput("user_input", "question-1", { threadId: sideChat }));
    // Its coordinator answers a subagent's question, but not its approval.
    yield* notifications.handle(needsInput("user_input", "question-2", { threadId: subagent }));
    // Nor does a background wait on the user turn that question into a notice.
    const signingIn = addThread("signing-in", "Sign in", {
      lineage: {
        parentThreadId: threadId,
        relationshipToParent: "subagent",
        rootThreadId: threadId,
      },
      pendingBackgroundTasks: [
        { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
      ],
    });
    yield* notifications.handle(needsInput("user_input", "question-3", { threadId: signingIn }));
    yield* notifications.handle(needsInput("approval", "request-1", { threadId: subagent }));
    yield* TestClock.adjust("10 seconds");

    assert.deepEqual(
      sent.map(({ body }) => [body.event, body.threadId, body.message, body.count]),
      [
        ["completion", "fork", "Try another way finished its turn.", 1],
        ["approval", threadId, "Fix login is waiting for your approval.", 1],
      ],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("skips an unreadable thread, logs it once, and still notifies about the others", () => {
  const damaged = ThreadId.make("damaged");
  const diskError = ThreadId.make("disk-error");
  const { sent, layer } = makeHarness({ unreadable: [damaged], databaseFailed: diskError });
  const logged: Array<unknown> = [];
  const logger = Logger.make(({ message }) => void logged.push(message));
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    yield* notifications.handle(settled("failed", { threadId: damaged }));
    yield* notifications.handle(settled("failed", { threadId: diskError }));
    yield* notifications.handle(settled("failed"));
    yield* notifications.handle(settled("failed", { threadId: damaged }));
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(
      sent.map(({ body }) => [body.threadId, body.count]),
      [[threadId, 1]],
    );
    assert.deepEqual(logged, [
      ["Skipped notifications for a thread that could not be read.", { threadId: damaged }],
      [
        "Could not read the webhook notification subject.",
        { threadId: diskError, reason: "ProjectionStoreReadError" },
      ],
    ]);
  }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))));
});

it.effect("bounds a thread's batch, keeping the most urgent notices", () => {
  const { sent, layer } = makeHarness({ switches: { notifyOnCompletion: true } });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    for (let turn = 0; turn < 30; turn++) yield* notifications.handle(settled("completed"));
    yield* notifications.handle(needsInput("approval", "request-1"));
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(sent.length, 1);
    assert.deepInclude(sent[0]!.body, { event: "approval", count: 20 });
  }).pipe(Effect.provide(layer));
});

it.effect("sends a few at a time and lets go of each request once it has the status", () =>
  Effect.gen(function* () {
    const answer = yield* Deferred.make<void>();
    const { sent, addThread, layer } = makeHarness({ respond: Deferred.await(answer) });
    yield* Effect.gen(function* () {
      const notifications = yield* WebhookNotifications.WebhookNotifications;
      for (let index = 0; index < 6; index++) {
        yield* notifications.notify(agentNotice(addThread(`thread-${index}`, "Busy")));
      }
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual(sent.length, 4);
      assert.isFalse(sent.some(({ signal }) => signal.aborted));

      yield* Deferred.succeed(answer, undefined);
      yield* TestClock.adjust("0 seconds");
      assert.strictEqual(sent.length, 6);
      // Aborted after the status, so a body the receiver never ends holds no socket.
      assert.isTrue(sent.every(({ signal }) => signal.aborted));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("limits how often agents notify, per thread and for the environment", () => {
  const { addThread, layer } = makeHarness();
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    const burst = (id: ThreadId) =>
      Effect.forEach(Array.from({ length: 6 }), () => notifications.notify(agentNotice(id)));
    const accepted = Array.from({ length: 5 }, () => "queued");
    assert.deepEqual(yield* burst(threadId), [...accepted, "rate-limited"]);
    for (let index = 0; index < 5; index++) {
      assert.deepEqual(yield* burst(addThread(`busy-${index}`, "Busy")), [
        ...accepted,
        "rate-limited",
      ]);
    }
    assert.strictEqual(
      yield* notifications.notify(agentNotice(addThread("quiet", "Quiet"))),
      "rate-limited",
    );

    yield* TestClock.adjust("10 minutes");
    assert.strictEqual(yield* notifications.notify(agentNotice()), "queued");
  }).pipe(Effect.provide(layer));
});

it.effect("sends what is queued at shutdown, and gives up on a receiver that stalls", () =>
  Effect.gen(function* () {
    for (const respond of [Effect.void, Effect.never]) {
      const { sent, layer } = makeHarness({ respond });
      const scope = yield* Scope.make();
      const notifications = Context.get(
        yield* Layer.buildWithScope(layer, scope),
        WebhookNotifications.WebhookNotifications,
      );
      yield* notifications.handle(settled("failed"));
      // As a closing runtime does it.
      const closing = yield* Effect.forkChild(
        Effect.uninterruptible(Scope.close(scope, Exit.void)),
      );
      yield* TestClock.adjust("2 seconds");
      assert.isDefined(closing.pollUnsafe());
      assert.strictEqual(sent.length, 1);
      assert.deepInclude(sent[0]!.body, { event: "failure" });
    }
  }),
);

it.effect("tells an agent when no webhook is set", () => {
  const { layer } = makeHarness({ url: "" });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    assert.strictEqual(yield* notifications.notify(agentNotice()), "not-configured");
  }).pipe(Effect.provide(layer));
});

it.effect("refuses a webhook that is not public https, without naming the URL", () =>
  Effect.gen(function* () {
    for (const [url, status, reason] of [
      ["http://hooks.example.test/notify/secret-token", 200, "invalid-url"],
      ["https://internal.example.test/notify/secret-token", 200, "private-address"],
      [HOOK_URL, 500, "rejected"],
    ] as const) {
      // The MCP receiver allowlist must not let a notification go out in plain text.
      const { sent, layer } = makeHarness({ url, status, allowsPlaintext: true });
      const [error, refusal] = yield* WebhookNotifications.WebhookNotifications.pipe(
        Effect.flatMap((notifications) =>
          Effect.all([
            Effect.flip(notifications.sendTest()),
            notifications.checkUrl(url).pipe(
              Effect.as(null),
              Effect.catch((failure) => Effect.succeed(failure.reason)),
            ),
          ]),
        ),
        Effect.provide(layer),
      );
      assert.strictEqual(refusal, reason === "rejected" ? null : reason);
      assert.deepInclude(error, { _tag: "WebhookNotificationError", reason });
      assert.notInclude(error.message, "secret-token");
      assert.strictEqual(sent.length, status === 500 ? 1 : 0);
    }
  }),
);
