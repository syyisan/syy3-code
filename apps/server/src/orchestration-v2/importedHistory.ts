import {
  type ChatAttachment,
  EventId,
  MessageId,
  type ThreadId,
  TurnItemId,
  type OrchestrationMessageContext,
  type OrchestrationV2Actor,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** One message of a conversation that happened before its thread ran here. */
export interface ImportedHistoryMessage {
  readonly role: "user" | "assistant" | "reasoning";
  readonly text: string;
  readonly createdAt: string;
  /** Who wrote a user message; the user when absent. */
  readonly createdBy?: OrchestrationV2Actor;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
}

export const importedMessageIdentity = (prefix: string, threadId: ThreadId, index: number) => {
  const suffix = String(index).padStart(6, "0");
  return {
    messageId: MessageId.make(`${threadId}:${suffix}`),
    turnItemId: TurnItemId.make(`${prefix}:turn-item:${threadId}:${suffix}`),
  };
};

/**
 * The run-less events for one imported message. A thread marked `v1_import` hands these to its
 * first run as context. `prefix` names the importer, so two importers' ids never collide.
 */
export function importedMessageEvents(input: {
  readonly prefix: string;
  readonly threadId: ThreadId;
  readonly index: number;
  readonly message: ImportedHistoryMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.index + 1;
  const { messageId, turnItemId } = importedMessageIdentity(
    input.prefix,
    input.threadId,
    input.index,
  );
  const at = DateTime.makeUnsafe(input.message.createdAt);
  const createdBy = input.message.createdBy ?? "user";
  const attachments = input.message.attachments ?? [];
  const context = input.message.context === undefined ? {} : { context: input.message.context };
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? createdBy : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    ...context,
    attachments,
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy,
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          ...context,
          attachments,
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          ...(attachments.length === 0 ? {} : { attachments }),
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${input.prefix}:message:${messageId}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}
