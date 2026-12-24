import { msg } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  CommandId,
  EnvironmentAuthorizationError,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { StartThreadTurnInput } from "@t3tools/client-runtime/operations";
import { EnvironmentRpcUnavailableError } from "@t3tools/client-runtime/rpc";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  type UnconfirmedSideChatFork,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import * as Schema from "effect/Schema";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { startPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { fingerprintSideChatMessage } from "./sideChatMessageFingerprint";

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);
const isRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string; readonly attachmentFiles: ReadonlyArray<Blob | null> };

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

/**
 * Starts side chats from `threadRef`, or offers none when it is null. `open` forks the thread,
 * sends `message` with `readSettings()` and shows the tab; it resolves false when the side chat did
 * not start. `openDraft` leaves `draft` unsent in the side chat's composer instead, and returns false
 * at once when another side chat is still starting, so the caller can keep what it would have sent.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
  const pendingRef = useRef(false);
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const discard = (threadRef: ScopedThreadRef, targetThreadId: ThreadId) =>
    void deleteThread({
      environmentId: threadRef.environmentId,
      input: { threadId: targetThreadId, onlyIfUnused: true },
    });
  const sendInitialMessage = async (
    threadRef: ScopedThreadRef,
    fork: UnconfirmedSideChatFork,
    message: SideChatMessage,
    { runtimeMode, modelSelection }: ReturnType<typeof input.readSettings>,
    fingerprint: string | null,
    openPanel: ReturnType<typeof startPanelOpen>,
  ): Promise<boolean> => {
    const { titleSeed, attachmentFiles: _attachmentFiles, ...content } = message;
    const initialMessage = fork.initialMessage ?? {
      commandId: CommandId.make(randomUUID()),
      messageId: newMessageId(),
      ...(fingerprint === null ? {} : { fingerprint }),
    };
    unconfirmedForks.write(threadRef, { ...fork, initialMessage });
    const turn = await startThreadTurn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: fork.targetThreadId,
        commandId: initialMessage.commandId,
        message: { messageId: initialMessage.messageId, role: "user", ...content },
        ...(modelSelection === undefined ? {} : { modelSelection }),
        titleSeed,
        runtimeMode,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
        resendUntilAnswered: true,
      },
    });
    if (turn._tag === "Failure") {
      const error = squashAtomCommandFailure(turn);
      const needsConfirmation =
        isAtomCommandOutcomeUnknown(turn) ||
        isRpcUnavailable(error) ||
        (fork.initialMessage !== undefined && isAuthorizationError(error));
      if (!needsConfirmation) {
        unconfirmedForks.write(threadRef, null);
        discard(threadRef, fork.targetThreadId);
      }
      reportFailure(turn, m(msg("Could not send the side chat message.")));
      return false;
    }
    unconfirmedForks.write(threadRef, null);
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, fork.targetThreadId));
    return true;
  };
  const start = async (
    threadRef: ScopedThreadRef,
    content: SideChatStart,
    override: ModelSelection | undefined,
    openPanel: ReturnType<typeof startPanelOpen>,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection: defaultSelection } = input.readSettings();
    const modelSelection = override ?? defaultSelection;
    const settings = { runtimeMode, modelSelection };
    const fingerprint = message
      ? await fingerprintSideChatMessage(message, message.attachmentFiles)
      : null;
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(
          threadRef,
          (targetThreadId) =>
            readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId)),
          {
            fingerprint,
            onDiscard: (targetThreadId) => discard(threadRef, targetThreadId),
          },
        )
      : null;
    if (reused?.initialMessage !== undefined && message !== undefined) {
      return sendInitialMessage(threadRef, reused, message, settings, fingerprint, openPanel);
    }
    const forkRequest = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    const { targetThreadId, commandId } = forkRequest;
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, forkRequest);
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
        title: "Side chat",
      },
    });
    const outcomeUnknown =
      fork._tag === "Failure" &&
      (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
    if (!outcomeUnknown) unconfirmedForks.write(threadRef, null);
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      discard(threadRef, targetThreadId);
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(threadRef, content, override, openPanel, false);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")));
      discard(threadRef, targetThreadId);
      return false;
    }
    // A reused side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat))
      return start(threadRef, content, override, openPanel, false);
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard(threadRef, targetThreadId);
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      return sendInitialMessage(threadRef, forkRequest, message, settings, fingerprint, openPanel);
    }
    const drafts = useComposerDraftStore.getState();
    if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
    if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
    return true;
  };
  const begin = async (content: SideChatStart, modelSelection?: ModelSelection) => {
    const { threadRef } = input;
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content, modelSelection, startPanelOpen()).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    available: input.threadRef !== null,
    open: useStableCallback((message?: SideChatMessage, modelSelection?: ModelSelection) =>
      begin(message ? { message } : {}, modelSelection),
    ),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}
