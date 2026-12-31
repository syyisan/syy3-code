import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProviderDriverKind,
  withMessageSenderNote,
} from "@t3tools/contracts";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import { hasClaudeSkillMention } from "../provider/Drivers/ClaudeSkillDispatch.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isUnreadSteer } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { isProviderCommand } from "./runOutput.ts";

type PromptPart = Parameters<typeof withMessageSenderNote>[0] &
  Pick<OrchestrationV2ConversationMessage, "text" | "context" | "createdBy">;

const promptPartText = (
  part: PromptPart,
  previousCreatedBy: PromptPart["createdBy"] | undefined,
) => {
  const text = withMessageSenderNote(
    part,
    projectComposerContextForProvider({
      text: part.text,
      records: part.context?.records ?? [],
    }),
  );
  return part.createdBy === "user" && previousCreatedBy === "agent"
    ? `User message:\n${text}`
    : text;
};

const canJoinPrompt = (message: OrchestrationV2ConversationMessage) =>
  message.delegatedCompletion === undefined &&
  message.notification === undefined &&
  !isSlashCommand(message) &&
  !isProviderCommand(message);

/** Adds the queued steers waiting for `run` to its first prompt, in order, while they fit. */
export const joinWaitingSteers = Effect.fn("ProviderTurnStartService.joinWaitingSteers")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly providerMessage: OrchestrationV2ConversationMessage;
    readonly promptText: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly driver: ProviderDriverKind;
  }) {
    const { run } = input;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const steers: Array<{
      readonly queued: OrchestrationV2Run;
      readonly message: OrchestrationV2ConversationMessage;
    }> = [];
    let { promptText, attachments } = input;
    if (!canJoinPrompt(input.providerMessage)) return { steers, promptText, attachments };
    const { thread, runs } = yield* store.getThreadRecords(run.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    const waiting = runs
      .filter((queued) => queued.steerWhenReadyRunId === run.id)
      .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal));
    if (waiting.length === 0) return { steers, promptText, attachments };
    const messages = yield* store.getMessagesById(
      run.threadId,
      waiting.map((queued) => queued.userMessageId),
    );
    let previous = input.providerMessage;
    for (const queued of waiting) {
      const message = messages.get(queued.userMessageId);
      if (
        message === undefined ||
        !canJoinPrompt(message) ||
        queued.freshContext === true ||
        queued.outputSchema !== undefined ||
        !modelSelectionsEqual(
          (message.followsThreadSelection === true ? thread : queued).modelSelection,
          run.modelSelection,
        ) ||
        // Claude expands one skill per message, so a steer naming one keeps its own turn.
        (input.driver === "claudeAgent" && hasClaudeSkillMention(message.text))
      )
        break;
      const text = promptPartText(message, previous.createdBy);
      const joined = [promptText, text].filter((part) => part !== "").join("\n\n");
      const files = [...attachments, ...message.attachments];
      if (
        joined.length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS ||
        getProviderAttachmentLimitError(files) !== undefined
      )
        break;
      promptText = joined;
      attachments = files;
      previous = message;
      steers.push({ queued, message });
    }
    return { steers, promptText, attachments };
  },
);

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
        .map((part, index) => promptPartText(part, promptMessages[index - 1]?.createdBy))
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
