import * as Schema from "effect/Schema";

/** syy3code: what a webhook notification is about. Each one has its own switch in settings. */
export const WebhookNotificationEvent = Schema.Literals([
  "completion",
  "approval",
  "input",
  "failure",
  "agent",
]);
export type WebhookNotificationEvent = typeof WebhookNotificationEvent.Type;

export const WebhookNotificationLevel = Schema.Literals(["info", "warning", "error"]);
export type WebhookNotificationLevel = typeof WebhookNotificationLevel.Type;

export const WebhookNotificationFailureReason = Schema.Literals([
  "not-configured",
  "invalid-url",
  "private-address",
  "unreadable-url",
  "unreachable",
  "rejected",
]);
export type WebhookNotificationFailureReason = typeof WebhookNotificationFailureReason.Type;

/** The webhook URL is a credential, so neither the message nor any field names it. */
export class WebhookNotificationError extends Schema.TaggedError<WebhookNotificationError>()(
  "WebhookNotificationError",
  {
    reason: WebhookNotificationFailureReason,
    status: Schema.optionalKey(Schema.Int),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "not-configured":
        return "No webhook URL is set.";
      case "invalid-url":
        return "The webhook URL must be an https:// address.";
      case "private-address":
        return "The webhook URL must point to a public address.";
      case "unreadable-url":
        return "The webhook URL could not be read from its secret provider.";
      case "unreachable":
        return "The webhook did not answer.";
      case "rejected":
        return this.status === undefined
          ? "The webhook refused the notification."
          : `The webhook refused the notification (HTTP ${this.status}).`;
    }
  }
}
