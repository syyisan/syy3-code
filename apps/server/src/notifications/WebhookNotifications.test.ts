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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

const makeHarness = (options: {
  readonly url?: string;
  readonly switches?: Partial<ServerSettings["webhookNotifications"]>;
  readonly status?: number;
}) => {
  const sent: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    webhookNotifications: {
      ...DEFAULT_SERVER_SETTINGS.webhookNotifications,
      url: options.url ?? HOOK_URL,
      ...options.switches,
    },
  };
  const layer = WebhookNotifications.layer.pipe(
    Layer.provide([
      MilestoneHub.layer,
      Layer.mock(ServerSettingsModule.ServerSettingsService)({
        getSettings: Effect.succeed(settings),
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
        getThreadShell: () => Effect.succeed({ title: "Fix login" } as never),
      }),
      Layer.succeed(McpWebhookTransport.WebhookTransport, {
        check: (url) =>
          url.hostname === "internal.example.test"
            ? Effect.fail(new McpWebhookTransport.WebhookAddressRejected({ message: "private" }))
            : Effect.void,
        allowsPlaintext: () => false,
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            const body =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            sent.push({ url: request.url, body: JSON.parse(body) });
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: options.status ?? 200 }),
            );
          }),
        ),
      ),
    ]),
  );
  return { sent, layer };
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
  overrides: { readonly id?: MilestoneId; readonly parentThreadId?: ThreadId } = {},
): MilestoneEvent => ({
  ...envelope(`settled-${outcome}`),
  type: "thread.run_settled",
  runId: RunId.make("run-1"),
  outcome,
  ...overrides,
});

const needsInput = (kind: "approval" | "user_input", requestId: string): MilestoneEvent => ({
  ...envelope(`needs-${requestId}`),
  type: "thread.needs_input",
  requestId: RuntimeRequestId.make(requestId),
  kind,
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

it.effect("sends nothing for an answered request, a switched-off event, or a child's turn", () => {
  const { sent, layer } = makeHarness({});
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    yield* notifications.handle(needsInput("approval", "request-1"));
    yield* notifications.handle({
      ...envelope("resolved-1"),
      type: "thread.input_resolved",
      requestId: RuntimeRequestId.make("request-1"),
      kind: "approval",
      resolution: "resolved",
    });
    // "Important only" leaves finished turns off.
    yield* notifications.handle(settled("completed"));
    yield* notifications.handle(
      settled("failed", { parentThreadId: ThreadId.make("parent"), id: MilestoneId.make("c") }),
    );
    assert.strictEqual(
      yield* notifications.notify({
        event: "completion",
        level: "info",
        title: "Deploy finished",
        message: "The deploy finished.",
        threadId,
      }),
      "disabled",
    );

    yield* TestClock.adjust("10 seconds");

    assert.deepEqual(sent, []);
  }).pipe(Effect.provide(layer));
});

it.effect("tells an agent when no webhook is set", () => {
  const { layer } = makeHarness({ url: "" });
  return Effect.gen(function* () {
    const notifications = yield* WebhookNotifications.WebhookNotifications;
    assert.strictEqual(
      yield* notifications.notify({
        event: "agent",
        level: "info",
        title: "Deploy finished",
        message: "All green.",
        threadId,
      }),
      "not-configured",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("refuses a webhook that is not public https, without naming the URL", () =>
  Effect.gen(function* () {
    for (const [url, status, reason] of [
      ["http://hooks.example.test/notify/secret-token", 200, "invalid-url"],
      ["https://internal.example.test/notify/secret-token", 200, "private-address"],
      [HOOK_URL, 500, "rejected"],
    ] as const) {
      const { sent, layer } = makeHarness({ url, status });
      const error = yield* WebhookNotifications.WebhookNotifications.pipe(
        Effect.flatMap((notifications) => notifications.sendTest()),
        Effect.flip,
        Effect.provide(layer),
      );
      assert.deepInclude(error, { _tag: "WebhookNotificationError", reason });
      assert.notInclude(error.message, "secret-token");
      assert.strictEqual(sent.length, status === 500 ? 1 : 0);
    }
  }),
);
