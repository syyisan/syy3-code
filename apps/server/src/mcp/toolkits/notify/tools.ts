import { APP_NAME } from "@t3tools/shared/appIdentity";
import {
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  WebhookNotificationLevel,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as WebhookNotifications from "../../../notifications/WebhookNotifications.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const NotifyUserTool = Tool.make("syy3_notify_user", {
  description: `Notify the user on their phone or another device through this environment's webhook. Only when they asked to be told ("ping me when…", "let me know when the deploy is done"), or an unattended or scheduled task finds something they must act on soon. Not for progress, ordinary replies, or to say your turn ended: ${APP_NAME} already sends turn, approval and question notices as the user chose. \`disabled\`, \`not_configured\` or \`rate_limited\`: don't retry; say so once.`,
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "A short headline, such as `Deploy finished`.",
    }),
    message: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)).annotate({
      description: "What happened and what, if anything, the user should do.",
    }),
    level: Schema.optionalKey(WebhookNotificationLevel).annotate({
      description: "Defaults to `info`. `error` only for a failure that needs the user.",
    }),
  }),
  success: Schema.Struct({
    status: Schema.Literals(["queued", "disabled", "not_configured", "rate_limited"]),
    note: Schema.String,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    WebhookNotifications.WebhookNotifications,
  ],
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const NotifyToolkit = Toolkit.make(NotifyUserTool);
