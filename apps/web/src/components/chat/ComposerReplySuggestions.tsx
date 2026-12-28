import type { RunId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessageSquareReplyIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";

export const REPLY_SUGGESTION_SEND_DELAY_SECONDS = 5;

export interface ComposerReplySuggestionsProps {
  readonly threadKey: string;
  readonly runId: RunId;
  readonly replies: ReadonlyArray<string>;
  readonly canSend: boolean;
  readonly sendDisabledReason?: string | undefined;
  readonly cancelTrigger?: number | undefined;
  readonly onSendReply: (reply: string, runId: RunId) => Promise<boolean> | boolean | void;
  readonly onDismiss: () => void;
}

interface PendingReplySend {
  readonly threadKey: string;
  readonly runId: RunId;
  readonly reply: string;
  readonly remainingSeconds: number;
  readonly token: number;
  readonly cancelTrigger: number;
}

export function ComposerReplySuggestions({
  threadKey,
  runId,
  replies,
  canSend,
  sendDisabledReason,
  cancelTrigger = 0,
  onSendReply,
  onDismiss,
}: ComposerReplySuggestionsProps) {
  const gt = useGT();
  const ownerWindow = useOwnerWindow();
  const [pending, setPending] = useState<PendingReplySend | null>(null);
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  const [cancelledNotice, setCancelledNotice] = useState<{
    readonly threadKey: string;
    readonly runId: RunId;
    readonly reply: string;
  } | null>(null);
  const nextTokenRef = useRef(1);
  const dispatchedTokenRef = useRef<number | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const onSendReplyStable = useStableCallback(onSendReply);

  const currentKey = `${threadKey}\u0000${runId}`;
  const isSending = sendingKey === currentKey;

  const activePending =
    pending !== null &&
    pending.threadKey === threadKey &&
    pending.runId === runId &&
    pending.cancelTrigger === cancelTrigger &&
    canSend &&
    !isSending
      ? pending
      : null;

  const activeCancelledNotice =
    cancelledNotice !== null &&
    cancelledNotice.threadKey === threadKey &&
    cancelledNotice.runId === runId &&
    activePending === null
      ? cancelledNotice.reply
      : null;

  const cancelPending = () => {
    if (activePending === null) return;
    setPending(null);
    setCancelledNotice({ threadKey, runId, reply: activePending.reply });
  };
  const cancelPendingStable = useStableCallback(cancelPending);

  const selectReply = (reply: string) => {
    if (!canSend || isSending || activePending !== null) return;
    const token = nextTokenRef.current++;
    setCancelledNotice(null);
    setPending({
      threadKey,
      runId,
      reply,
      remainingSeconds: REPLY_SUGGESTION_SEND_DELAY_SECONDS,
      token,
      cancelTrigger,
    });
  };

  const pendingToken = activePending?.token ?? null;
  const pendingRemainingSeconds = activePending?.remainingSeconds ?? null;
  const pendingReply = activePending?.reply ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the 1-second ownerWindow countdown timer and clears it on unmount or context change
  useEffect(() => {
    if (pendingToken === null || pendingRemainingSeconds === null || pendingReply === null) {
      return undefined;
    }
    const timer = ownerWindow.setTimeout(() => {
      if (pendingRemainingSeconds > 1) {
        setPending((current) =>
          current !== null && current.token === pendingToken
            ? { ...current, remainingSeconds: current.remainingSeconds - 1 }
            : current,
        );
        return;
      }
      if (dispatchedTokenRef.current === pendingToken) return;
      dispatchedTokenRef.current = pendingToken;
      setPending(null);
      setSendingKey(currentKey);
      void Promise.resolve(onSendReplyStable(pendingReply, runId)).then(
        (sent) => {
          if (sent === false) {
            setSendingKey((current) => (current === currentKey ? null : current));
          }
        },
        () => {
          setSendingKey((current) => (current === currentKey ? null : current));
        },
      );
    }, 1_000);
    return () => {
      ownerWindow.clearTimeout(timer);
    };
  }, [
    currentKey,
    onSendReplyStable,
    ownerWindow,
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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to ownerWindow Escape keydown while a countdown is active
  useEffect(() => {
    if (pendingToken === null) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      cancelPendingStable();
    };
    ownerWindow.addEventListener("keydown", handleKeyDown, true);
    return () => {
      ownerWindow.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [cancelPendingStable, ownerWindow, pendingToken]);

  const statusText =
    activePending !== null
      ? gt(
          'Sending "{reply}" in {seconds, plural, one {{seconds} second} other {{seconds} seconds}}',
          {
            reply: activePending.reply,
            seconds: activePending.remainingSeconds,
          },
        )
      : activeCancelledNotice !== null
        ? gt('Cancelled sending "{reply}"', { reply: activeCancelledNotice })
        : "";

  return (
    <ComposerBanner.Attachment data-composer-reply-suggestions="true">
      <ComposerBanner.Root
        variant="info"
        density="comfortable"
        role="region"
        aria-label={gt("Suggested replies")}
      >
        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {statusText}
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
          <ComposerBanner.Row layout="wrap-actions">
            <ComposerBanner.Icon className="h-(--composer-banner-icon-column) self-start">
              <MessageSquareReplyIcon />
            </ComposerBanner.Icon>
            <ComposerBanner.Content className="min-w-0 flex-wrap items-center gap-1.5 py-0.5">
              {replies.map((reply) => (
                <Button
                  key={reply}
                  variant="outline"
                  size="xs-multiline"
                  disabled={!canSend || isSending}
                  title={canSend ? undefined : sendDisabledReason}
                  dir="auto"
                  className="max-w-full text-left wrap-anywhere"
                  onClick={() => selectReply(reply)}
                >
                  {reply}
                </Button>
              ))}
            </ComposerBanner.Content>
            <ComposerBanner.Actions>
              <ComposerBanner.Dismiss
                aria-label={gt("Dismiss suggested replies")}
                onClick={() => {
                  setPending(null);
                  setCancelledNotice(null);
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
