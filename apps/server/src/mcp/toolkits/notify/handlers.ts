import * as Effect from "effect/Effect";

import * as WebhookNotifications from "../../../notifications/WebhookNotifications.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { NotifyToolkit } from "./tools.ts";

const NOTES = {
  queued: "Queued. It goes out within a few seconds, with others from this thread.",
  disabled:
    "Agent notifications are turned off in this environment's settings. Do not retry; the user chose this.",
  not_configured:
    "No notification webhook is set up in this environment. Do not retry; the user can add one in Settings.",
  rate_limited:
    "Not sent: too many notifications in the last few minutes. Do not retry; tell the user in your reply instead.",
} as const;

const STATUS = {
  queued: "queued",
  disabled: "disabled",
  "not-configured": "not_configured",
  "rate-limited": "rate_limited",
} as const satisfies Record<WebhookNotifications.WebhookNotifyOutcome, keyof typeof NOTES>;

export const layer = McpToolAccess.toLayer(NotifyToolkit, {
  syy3_notify_user: McpToolAccess.actsAsCaller(({ title, message, level }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const notifications = yield* WebhookNotifications.WebhookNotifications;
      const outcome = yield* notifications
        .notify({
          event: "agent",
          level: level ?? "info",
          title,
          message,
          threadId: scope.thread?.threadId ?? null,
        })
        .pipe(Effect.catchTags({ ServerSettingsError: () => Effect.fail(unavailable()) }));
      const status = STATUS[outcome];
      return { status, note: NOTES[status] };
    }),
  ),
});
