import type { RunId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareReplyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type * as React from "react";

import { isCommandPaletteOpen } from "~/commandPaletteBus";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { ESCAPE_LAYER_SELECTOR } from "./composerFocusRedirect";

export const REPLY_SUGGESTION_SEND_DELAY_SECONDS = 5;

export type ReplySuggestionSendResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason?: string | undefined };

export interface ComposerReplySuggestionsProps {
  readonly threadKey: string;
  readonly runId: RunId;
  readonly replies: ReadonlyArray<string>;
  readonly canSend: boolean;
  readonly isConnected?: boolean | undefined;
  readonly sendDisabledReason?: string | undefined;
  readonly cancelTrigger?: number | undefined;
  readonly onSendReply: (
    reply: string,
    runId: RunId,
  ) => Promise<boolean | ReplySuggestionSendResult> | boolean | ReplySuggestionSendResult | void;
  readonly onDismiss: () => void;
}

interface PendingReplySend {
  readonly threadKey: string;
  readonly runId: RunId;
  readonly reply: string;
  readonly deadlineMs: number;
  readonly remainingSeconds: number;
  readonly token: number;
  readonly cancelTrigger: number;
}

interface ScopedText {
  readonly threadKey: string;
  readonly runId: RunId;
  readonly text: string;
}

function normalizeSendResult(
  result: boolean | ReplySuggestionSendResult | void,
): ReplySuggestionSendResult {
  if (typeof result === "boolean") return { ok: result };
  if (result === undefined) return { ok: true };
  return result;
}

export function ComposerReplySuggestions({
  threadKey,
  runId,
  replies,
  canSend,
  isConnected = true,
  sendDisabledReason,
  cancelTrigger = 0,
  onSendReply,
  onDismiss,
}: ComposerReplySuggestionsProps) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [pending, setPending] = useState<PendingReplySend | null>(null);
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState<ScopedText | null>(null);
  const [rejectionNotice, setRejectionNotice] = useState<ScopedText | null>(null);
  const nextTokenRef = useRef(1);
  const dispatchedTokenRef = useRef<number | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const onSendReplyStable = useStableCallback(onSendReply);

  const currentKey = `${threadKey}\u0000${runId}`;
  const isSending = sendingKey === currentKey;
  const effectiveCanSend = canSend && isConnected;
  const validContextKey = effectiveCanSend
    ? `${threadKey}\u0000${runId}\u0000${cancelTrigger}`
    : null;
  const [lastValidContextKey, setLastValidContextKey] = useState(validContextKey);
  if (lastValidContextKey !== validContextKey) {
    setLastValidContextKey(validContextKey);
    if (pending !== null) {
      setPending(null);
    }
  }

  const activePending =
    pending !== null &&
    pending.threadKey === threadKey &&
    pending.runId === runId &&
    pending.cancelTrigger === cancelTrigger &&
    effectiveCanSend &&
    !isSending
      ? pending
      : null;

  const activeStatusText =
    statusAnnouncement !== null &&
    statusAnnouncement.threadKey === threadKey &&
    statusAnnouncement.runId === runId
      ? statusAnnouncement.text
      : "";

  const activeRejectionText =
    rejectionNotice !== null &&
    rejectionNotice.threadKey === threadKey &&
    rejectionNotice.runId === runId &&
    activePending === null
      ? rejectionNotice.text
      : null;

  const cancelPending = () => {
    if (activePending === null) return;
    const cancelledReply = activePending.reply;
    setPending(null);
    setStatusAnnouncement({
      threadKey,
      runId,
      text: gt('Cancelled sending "{reply}"', { reply: cancelledReply }),
    });
  };
  const cancelPendingStable = useStableCallback(cancelPending);

  const canCancelOnEscape = (event: KeyboardEvent | React.KeyboardEvent): boolean => {
    if (event.key !== "Escape" || event.defaultPrevented) return false;
    const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
    if (nativeEvent.isComposing || nativeEvent.keyCode === 229) return false;
    if (isCommandPaletteOpen(ownerWindow)) return false;
    if (ownerWindow.document.querySelector(ESCAPE_LAYER_SELECTOR) !== null) return false;
    return true;
  };
  const canCancelOnEscapeStable = useStableCallback(canCancelOnEscape);

  const selectReply = (reply: string) => {
    if (!effectiveCanSend || isSending || activePending !== null) return;
    const token = nextTokenRef.current++;
    const deadlineMs = Date.now() + REPLY_SUGGESTION_SEND_DELAY_SECONDS * 1_000;
    setRejectionNotice(null);
    setStatusAnnouncement({
      threadKey,
      runId,
      text: gt(
        'Sending "{reply}" in {seconds, plural, one {{seconds} second} other {{seconds} seconds}}',
        {
          reply,
          seconds: REPLY_SUGGESTION_SEND_DELAY_SECONDS,
        },
      ),
    });
    setPending({
      threadKey,
      runId,
      reply,
      deadlineMs,
      remainingSeconds: REPLY_SUGGESTION_SEND_DELAY_SECONDS,
      token,
      cancelTrigger,
    });
  };

  const pendingToken = activePending?.token ?? null;
  const pendingDeadlineMs = activePending?.deadlineMs ?? null;
  const pendingRemainingSeconds = activePending?.remainingSeconds ?? null;
  const pendingReply = activePending?.reply ?? null;

  const announceSendOutcome = useStableCallback(
    (sentReply: string, outcome: ReplySuggestionSendResult) => {
      if (outcome.ok) {
        setStatusAnnouncement({
          threadKey,
          runId,
          text: gt('Sent "{reply}"', { reply: sentReply }),
        });
        return;
      }
      setSendingKey((current) => (current === currentKey ? null : current));
      const failureMessage = outcome.reason ?? gt('Could not send "{reply}"', { reply: sentReply });
      setStatusAnnouncement({ threadKey, runId, text: failureMessage });
      if (outcome.reason) {
        setRejectionNotice({ threadKey, runId, text: outcome.reason });
      }
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives deadline-based countdown ticks on ownerWindow and clears the timer on cancel or unmount
  useEffect(() => {
    if (
      pendingToken === null ||
      pendingDeadlineMs === null ||
      pendingRemainingSeconds === null ||
      pendingReply === null
    ) {
      return undefined;
    }

    const dispatchAtDeadline = () => {
      if (dispatchedTokenRef.current === pendingToken) return;
      dispatchedTokenRef.current = pendingToken;
      setPending(null);
      setSendingKey(currentKey);
      void Promise.resolve(onSendReplyStable(pendingReply, runId)).then(
        (raw) => {
          announceSendOutcome(pendingReply, normalizeSendResult(raw));
        },
        () => {
          announceSendOutcome(pendingReply, { ok: false });
        },
      );
    };

    const remainingMs = pendingDeadlineMs - Date.now();
    if (remainingMs <= 0) {
      dispatchAtDeadline();
      return undefined;
    }
    const nextTickMs = Math.min(1_000, ((remainingMs - 1) % 1_000) + 1);
    const timer = ownerWindow.setTimeout(() => {
      const afterMs = pendingDeadlineMs - Date.now();
      if (afterMs <= 0) {
        dispatchAtDeadline();
        return;
      }
      const nextSeconds = Math.max(1, Math.ceil(afterMs / 1_000));
      setPending((current) =>
        current !== null && current.token === pendingToken
          ? { ...current, remainingSeconds: nextSeconds }
          : current,
      );
    }, nextTickMs);
    return () => {
      ownerWindow.clearTimeout(timer);
    };
  }, [
    announceSendOutcome,
    currentKey,
    onSendReplyStable,
    ownerWindow,
    pendingDeadlineMs,
    pendingRemainingSeconds,
    pendingReply,
    pendingToken,
    runId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus to the Cancel button when the countdown starts for keyboard cancellation
  useEffect(() => {
    if (pendingToken === null) return;
    cancelButtonRef.current?.focus();
  }, [pendingToken]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens on bubble phase so open menus, dialogs, IME, and inner controls take Escape first
  useEffect(() => {
    if (pendingToken === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!canCancelOnEscapeStable(event)) return;
      event.preventDefault();
      cancelPendingStable();
    };
    ownerWindow.addEventListener("keydown", handleKeyDown);
    return () => {
      ownerWindow.removeEventListener("keydown", handleKeyDown);
    };
  }, [canCancelOnEscapeStable, cancelPendingStable, ownerWindow, pendingToken]);

  return (
    <ComposerBanner.Attachment
      data-composer-reply-suggestions="true"
      onKeyDown={(event) => {
        if (activePending === null || !canCancelOnEscape(event)) return;
        event.preventDefault();
        event.stopPropagation();
        cancelPending();
      }}
    >
      <ComposerBanner.Root
        variant="info"
        density="comfortable"
        role="region"
        aria-label={gt("Suggested replies")}
      >
        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {activeStatusText}
        </div>
        {activePending !== null ? (
          <ComposerBanner.Row layout="wrap-actions">
            <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
              <MessageSquareReplyIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content className="min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
              <span dir="auto" className="font-medium wrap-anywhere text-foreground">
                {activePending.reply}
              </span>
              <span className="text-muted-foreground tabular-nums">
                {gt("Sending in {seconds}s", { seconds: activePending.remainingSeconds })}
              </span>
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <Button ref={cancelButtonRef} variant="outline" size="xs" onClick={cancelPending}>
                {gt("Cancel")}
              </Button>
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        ) : (
          <ComposerBanner.Row>
            <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
              <MessageSquareReplyIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content className="min-w-0 flex-wrap items-center gap-1.5 py-0.5">
              {replies.map((reply) => (
                <Button
                  key={reply}
                  variant="outline"
                  size="xs-multiline"
                  disabled={!effectiveCanSend || isSending}
                  title={effectiveCanSend ? undefined : sendDisabledReason}
                  dir="auto"
                  className="max-w-full text-left wrap-anywhere"
                  onClick={() => selectReply(reply)}
                >
                  {reply}
                </Button>
              ))}
              {activeRejectionText !== null ? (
                <span className="w-full text-xs text-destructive-foreground">
                  {activeRejectionText}
                </span>
              ) : null}
            </ComposerBanner.Content>
            <ComposerBanner.Actions className="self-start">
              <ComposerBanner.Dismiss
                aria-label={gt("Dismiss suggested replies")}
                onClick={() => {
                  setPending(null);
                  setStatusAnnouncement(null);
                  setRejectionNotice(null);
                  onDismiss();
                }}
              />
            </ComposerBanner.Actions>
          </ComposerBanner.Row>
        )}
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
