import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as WebhookNotifications from "../../../notifications/WebhookNotifications.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as NotifyHandlers from "./handlers.ts";
import { NotifyToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:notify");

it.effect("sends as the calling thread and tells the agent not to retry when switched off", () =>
  Effect.gen(function* () {
    const notices: Array<WebhookNotifications.WebhookNotice> = [];
    let outcome: WebhookNotifications.WebhookNotifyOutcome = "queued";
    const layerDependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:notify"),
        requestNamespace: "provider:notify",
        thread: {
          threadId,
          providerSessionId: "provider:notify",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      }),
      Layer.mock(WebhookNotifications.WebhookNotifications)({
        notify: (notice) =>
          Effect.sync(() => {
            notices.push(notice);
            return outcome;
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* NotifyToolkit;
      const call = (params: Parameters<typeof toolkit.handle<"syy3_notify_user">>[1]) =>
        toolkit.handle("syy3_notify_user", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      expect(yield* call({ title: "Deploy finished", message: "All green." })).toMatchObject({
        status: "queued",
      });
      expect(notices).toEqual([
        {
          event: "agent",
          level: "info",
          title: "Deploy finished",
          message: "All green.",
          threadId,
        },
      ]);
      outcome = "disabled";
      expect(yield* call({ title: "Deploy finished", message: "All green." })).toMatchObject({
        status: "disabled",
        note: expect.stringContaining("Do not retry"),
      });
      outcome = "not-configured";
      expect(yield* call({ title: "Deploy finished", message: "All green." })).toMatchObject({
        status: "not_configured",
        note: expect.stringContaining("Do not retry"),
      });
      outcome = "rate-limited";
      expect(yield* call({ title: "Deploy finished", message: "All green." })).toMatchObject({
        status: "rate_limited",
        note: expect.stringContaining("Do not retry"),
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(NotifyHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
);
