import {
  latestProviderTurnForAttempt,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

export function isLaunchCompletion(
  message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "notification">,
) {
  return (
    message.creationSource === "server" &&
    message.notification?.source.kind === "system" &&
    message.notification.source.launchedThreadId !== undefined
  );
}

export function isLaunchNoticeItem(item: OrchestrationV2TurnItem) {
  return (
    item.type === "notification" &&
    item.source.kind === "system" &&
    item.source.launchedThreadId !== undefined
  );
}

export function isUnreadSteer(item: OrchestrationV2TurnItem) {
  if (item.type === "notification") {
    return isLaunchNoticeItem(item) && item.status === "pending";
  }
  return (
    item.type === "user_message" &&
    item.status === "pending" &&
    (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
  );
}

/** A question notice shares the source kind, but only it reports `updated`. */
export function isDelegatedResultItem(item: OrchestrationV2TurnItem) {
  return (
    item.type === "notification" &&
    item.source.kind === "delegated_task" &&
    item.outcome !== "updated"
  );
}

/**
 * Whether a message was meant for the turn it was sent into, so a rewind of that turn discards it.
 * Reports of finished work are not: they stay true after the rewind.
 */
export const isSentToTurn = (
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
) => message.delegatedCompletion === undefined && message.notification === undefined;

/** Closes a steer nobody will resend and tells the person who sent it. */
export function unconfirmedSteerItems(input: {
  readonly item: OrchestrationV2TurnItem;
  readonly noticeId: TurnItemId;
  readonly text: string;
  readonly end: "Stop" | "its turn ended";
  readonly now: DateTime.Utc;
}): ReadonlyArray<OrchestrationV2TurnItem> {
  const { item, noticeId, text, end, now } = input;
  return [
    { ...item, status: "cancelled", completedAt: now, updatedAt: now },
    {
      id: noticeId,
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      providerThreadId: item.providerThreadId ?? null,
      providerTurnId: item.providerTurnId ?? null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: item.ordinal,
      type: "system_notice",
      status: "completed",
      title: "Steer delivery not confirmed",
      message: `The agent did not confirm reading your steer before ${end}. It may not have been delivered. Resend it if needed: "${text}"`,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  ];
}

export function isBufferedProviderNotification(
  message: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "notification" | "delegatedCompletion"
  >,
): boolean {
  return (
    message.createdBy === "agent" &&
    message.creationSource === "provider" &&
    message.notification !== undefined &&
    message.delegatedCompletion === undefined
  );
}

/** Acceptance and receipts cannot commit atomically; reuse message ids for at-least-once delivery. */
export function isUndeliveredMailboxSteer(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs" | "providerTurns">,
  messageId: MessageId,
): boolean {
  const message = projection.messages.find((candidate) => candidate.id === messageId);
  if (message?.delegatedCompletion === undefined) return false;
  const run = projection.runs.find((candidate) => candidate.id === message.runId);
  return (
    run !== undefined &&
    run.userMessageId !== message.id &&
    (["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status) ||
      latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId)?.status ===
        "completed")
  );
}
