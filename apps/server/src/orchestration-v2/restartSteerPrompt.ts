import {
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isUnreadSteer } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

export const restartSteerPrompt = Effect.fn("ProviderTurnStartService.restartSteerPrompt")(
  function* (input: {
    readonly attempt: OrchestrationV2RunAttempt;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly manualResume: boolean;
    readonly supportsReceipts: boolean;
  }) {
    const { attempt, providerMessage } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Read after the interrupt settles so late receipts from the previous turn are visible.
    const carriedSteers =
      attempt.reason === "steering_restart" &&
      input.supportsReceipts &&
      !input.manualResume &&
      !isSlashCommandMessage(providerMessage) &&
      !isProviderCommand(providerMessage) &&
      input.attempts.some(
        (previous) =>
          previous.runId === attempt.runId &&
          previous.attemptOrdinal === attempt.attemptOrdinal - 1 &&
          previous.providerInstanceId === attempt.providerInstanceId &&
          previous.providerThreadId === attempt.providerThreadId,
      )
        ? (yield* store.getThreadRecords(providerMessage.threadId, ["turnItems"], {
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
            turnItemRunIds: [attempt.runId],
          })).turnItems
            .flatMap((item) =>
              item.type === "user_message" &&
              item.providerThreadId === attempt.providerThreadId &&
              item.messageId !== providerMessage.id &&
              !item.textOmitted &&
              !isSlashCommandMessage({ role: "user", text: item.text }) &&
              isUnreadSteer(item)
                ? [item]
                : [],
            )
            .toSorted((a, b) => a.ordinal - b.ordinal)
        : [];
    const promptOf = (
      promptMessages: ReadonlyArray<
        (typeof carriedSteers)[number] | OrchestrationV2ConversationMessage
      >,
    ) =>
      promptMessages
        .map((part, index) => {
          const text = withMessageSenderNote(
            part,
            projectComposerContextForProvider({
              text: part.text,
              records: part.context?.records ?? [],
            }),
          );
          return part.createdBy === "user" && promptMessages[index - 1]?.createdBy === "agent"
            ? `User message:\n${text}`
            : text;
        })
        .join("\n\n");
    const combined = promptOf([...carriedSteers, providerMessage]);
    // Too long to send together, so the steers run after this turn instead.
    const steers = combined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ? [] : carriedSteers;
    return {
      promptText: steers === carriedSteers ? combined : promptOf([providerMessage]),
      promptAttachments: [...steers, providerMessage].flatMap((part) => part.attachments),
      carriedSteerMessageIds: steers.map((steer) => steer.messageId),
    };
  },
);

/** Unread steers whose text a pending handoff already gives the next provider. */
export const steersCoveredByHandoff = (
  pending: ReadonlyArray<OrchestrationV2TurnItem>,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
) => {
  const handedOver = new Set(
    handoffs.flatMap((handoff) => handoff.history?.messages.map((message) => message.itemId) ?? []),
  );
  return pending.filter((item) => isUnreadSteer(item) && handedOver.has(item.id));
};
