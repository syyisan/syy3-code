import { useAtomCommand } from "~/state/use-atom-command";
import type { EnvironmentId, PullRequestRef, PullRequestReviewVerdict } from "@t3tools/contracts";
import { CheckIcon, MessageSquareIcon, XCircleIcon, XIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

import { m } from "~/i18n/messages";

import { useStableCallback } from "~/hooks/useStableCallback";
import { TextFieldSpeechControls, useTextFieldSpeech } from "~/speech/useTextFieldSpeech";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";

import { isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { useConfirmSend } from "../translation/ContentTranslation";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { toastManager } from "../ui/toast";
import { postedReviewParts, readableFailure } from "./pullRequestDetail.logic";
import {
  type PendingReviewComment,
  pullRequestReviewKey,
  usePendingReviewComments,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";

import type { ChangeRequestTermKind } from "./changeRequestTerm";

const VERDICTS: ReadonlyArray<{
  readonly value: PullRequestReviewVerdict;
  readonly label: string;
  readonly sent: (term: ChangeRequestTermKind) => string;
  readonly icon: ReactNode;
}> = [
  {
    value: "comment",
    label: msg("Comment", { $context: "review verdict" }),
    sent: () => m(msg("Review submitted")),
    icon: <MessageSquareIcon className="size-3" />,
  },
  {
    value: "approve",
    label: msg("Approve", { $context: "review verdict" }),
    sent: (term) =>
      m(
        msg(
          "{term, select, mr {Merge request} cr {Change request} other {Pull request}} approved",
          { term },
        ),
      ),
    icon: <CheckIcon className="size-3" />,
  },
  {
    value: "request-changes",
    label: msg("Request changes"),
    sent: () => m(msg("Changes requested")),
    icon: <XCircleIcon className="size-3" />,
  },
];

const commentsFromOtherHeads = (
  comments: ReadonlyArray<PendingReviewComment>,
  headSha: string | undefined,
) => (headSha === undefined ? [] : comments.filter((comment) => comment.headSha !== headSha));

const commentLocation = ({ path, position }: PendingReviewComment) =>
  `${path}:${
    position.kind === "deleted" || (position.kind === "context" && position.side === "left")
      ? position.oldLine
      : position.newLine
  }`;

export function PullRequestReviewForm({
  environmentId,
  active,
  reference,
  headSha,
  completionScope,
  term,
  verdicts,
  requestChangesSummaryRequired,
  textareaRef,
  pending,
  onPendingChange,
  onSubmitted,
  onRefused,
}: {
  environmentId: EnvironmentId;
  /** False while the form stays mounted but hidden; dictation is cancelled then. */
  active: boolean;
  reference: PullRequestRef;
  /** The head on screen, which the review is pinned to. */
  headSha: string | undefined;
  completionScope: PullRequestCompletionScope | null;
  term: ChangeRequestTermKind;
  verdicts: ReadonlyArray<PullRequestReviewVerdict>;
  requestChangesSummaryRequired: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  pending: boolean;
  onPendingChange: (pending: boolean) => void;
  onSubmitted: () => void;
  onRefused: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const [requestedVerdict, setRequestedVerdict] = useState<PullRequestReviewVerdict>("comment");
  const comments = usePendingReviewComments(reference);
  const reviewKey = pullRequestReviewKey(reference);
  const body = usePullRequestReviewStore((store) => store.summaries[reviewKey] ?? "");
  const removeComments = usePullRequestReviewStore((store) => store.removeComments);
  const moveComments = usePullRequestReviewStore((store) => store.moveComments);
  const movedComments = commentsFromOtherHeads(comments, headSha);
  const setSummary = usePullRequestReviewStore((store) => store.setSummary);
  const speech = useTextFieldSpeech({
    environmentId,
    projectId: reference.projectId,
    ownerKey: JSON.stringify(["pr-review", environmentId, reviewKey]),
    text: body,
    textareaRef,
    onTextChange: (text) => setSummary(reviewKey, text),
    disabled: !active || pending,
  });
  const { cancel } = speech;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- discards a recording when the hidden form can no longer be submitted
  useEffect(() => {
    if (!active) cancel();
  }, [active, cancel]);
  const clearSummary = usePullRequestReviewStore((store) => store.clearSummary);
  const submitReview = useAtomCommand(pullRequestEnvironment.submitReview, {
    reportFailure: false,
  });

  const confirmSend = useConfirmSend();
  const shownHead = useStableCallback(() => headSha);
  const submittingRef = useRef(false);

  const offered = VERDICTS.filter((verdict) => verdicts.includes(verdict.value));
  const selectedVerdict =
    offered.find((verdict) => verdict.value === requestedVerdict) ?? offered[0];

  const submit = async (verdict: (typeof VERDICTS)[number], text: string) => {
    const draft = usePullRequestReviewStore.getState().drafts[reviewKey];
    const submittedComments = draft ?? [];
    if (
      pending ||
      submittingRef.current ||
      !canSubmit(verdict.value, text, submittedComments.length)
    )
      return;
    // Dictation can finish after the draft or the head changed.
    if (commentsFromOtherHeads(submittedComments, headSha).length > 0) return;
    const submittedBody = text;
    // Dictated text can arrive before the field reports it.
    setSummary(reviewKey, text);
    const hasSummary = text.trim().length > 0;
    const confirmed = await confirmSend({
      texts: [
        ...(hasSummary ? [{ label: gt("Review summary"), text }] : []),
        ...submittedComments.map((comment) => ({
          label: commentLocation(comment),
          text: comment.body,
        })),
      ],
      field: textareaRef,
      isCurrent: () => {
        const { summaries, drafts } = usePullRequestReviewStore.getState();
        return (
          (summaries[reviewKey] ?? "") === text &&
          drafts[reviewKey] === draft &&
          shownHead() === headSha
        );
      },
    });
    if (confirmed === null || submittingRef.current) return;
    const outgoingComments = hasSummary ? confirmed.slice(1) : confirmed;
    submittingRef.current = true;
    onPendingChange(true);
    const result = await submitReview({
      environmentId,
      input: {
        ...reference,
        ...(headSha === undefined ? {} : { expectedHeadSha: headSha }),
        verdict: verdict.value,
        body: hasSummary ? confirmed[0]! : submittedBody,
        comments: submittedComments.map((comment, index) => ({
          ...comment,
          body: outgoingComments[index]!,
        })),
      },
    });
    submittingRef.current = false;
    onPendingChange(false);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const posted = postedReviewParts(failure);
      if (posted !== null) {
        // Sending these again would post them twice.
        removeComments(
          reviewKey,
          submittedComments.slice(0, posted.comments).map((comment) => comment.id),
        );
        if (posted.body) clearSummary(reviewKey, submittedBody);
      }
      toastManager.add({
        type: "error",
        title:
          posted === null
            ? m(msg("The review could not be submitted"))
            : m(msg("Only part of the review was submitted")),
        description: readableFailure(
          failure,
          posted === null
            ? m(msg("The host refused the review. Your draft is still here to try again."))
            : m(msg("What was already posted has been removed from your draft.")),
        ),
      });
      onRefused();
      return;
    }
    // Preserve comments and summary edits made during submission.
    removeComments(
      reviewKey,
      submittedComments.map((comment) => comment.id),
    );
    clearSummary(reviewKey, submittedBody);
    toastManager.add({ type: "success", title: verdict.sent(term) });
    onSubmitted();
  };

  // Forgejo requires a summary when requesting changes, even with inline comments.
  const canSubmit = (verdict: PullRequestReviewVerdict, summary: string, commentCount: number) =>
    verdict === "request-changes" && requestChangesSummaryRequired
      ? summary.trim().length > 0
      : verdict === "approve" || summary.trim().length > 0 || commentCount > 0;
  const placeholder =
    selectedVerdict === undefined || canSubmit(selectedVerdict.value, "", comments.length)
      ? gt("Summarize your review (optional)")
      : selectedVerdict.value === "request-changes" && requestChangesSummaryRequired
        ? gt("Summarize your review (required to request changes)")
        : gt("Summarize your review or add line comments");

  return (
    <>
      <PullRequestMarkdownTextarea
        ref={textareaRef}
        completionScope={completionScope}
        rows={3}
        readOnly={speech.freezesEditor}
        value={body}
        placeholder={placeholder}
        aria-label={gt("Review summary")}
        onValueChange={(next) => setSummary(reviewKey, next)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || event.repeat) return;
          if (
            selectedVerdict !== undefined &&
            isCommentSubmitShortcut(event, body, pending || speech.preparing, true)
          ) {
            event.preventDefault();
            event.stopPropagation();
            speech.submitAfterDictation((text) => void submit(selectedVerdict, text));
          }
        }}
      />
      {headSha !== undefined && movedComments.length > 0 ? (
        <Alert variant="warning" size="compact" className="mt-2">
          <AlertTitle>
            <T>These line comments may be from earlier commits</T>
          </AlertTitle>
          <AlertDescription>
            <T>Check that their lines still match before you submit the review.</T>
            <ul className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
              {movedComments.map((comment) => (
                <li key={comment.id} className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-mono text-2xs wrap-anywhere">
                      {commentLocation(comment)}
                    </div>
                    <div className="line-clamp-2 wrap-anywhere">{comment.body}</div>
                  </div>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={pending}
                    aria-label={gt("Remove the comment on {location}", {
                      location: commentLocation(comment),
                    })}
                    onClick={() => removeComments(reviewKey, [comment.id])}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ul>
            <div>
              <Button
                size="xs"
                variant="outline"
                disabled={pending}
                onClick={() =>
                  moveComments(
                    reviewKey,
                    movedComments.map((comment) => comment.id),
                    headSha,
                  )
                }
              >
                <T>Keep them on the shown commits</T>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <TextFieldSpeechControls speech={speech} disabled={pending} />
        {offered.length > 1 ? (
          <Select
            value={selectedVerdict?.value ?? null}
            disabled={pending}
            onValueChange={(value) => {
              if (value !== null) setRequestedVerdict(value);
            }}
          >
            <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={gt("Review verdict")}>
              <span className="flex items-center gap-1.5">
                {selectedVerdict?.icon}
                {selectedVerdict ? resolve(selectedVerdict.label) : null}
              </span>
            </SelectTrigger>
            <SelectPopup side="top" alignItemWithTrigger={false}>
              {offered.map((verdict) => (
                <SelectItem key={verdict.value} value={verdict.value}>
                  <span className="flex items-center gap-1.5">
                    {verdict.icon}
                    {resolve(verdict.label)}
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        <Button
          size="xs"
          disabled={
            speech.preparing ||
            pending ||
            movedComments.length > 0 ||
            selectedVerdict === undefined ||
            (!canSubmit(selectedVerdict.value, body, comments.length) && !speech.blocksSubmission)
          }
          onClick={() => {
            if (selectedVerdict !== undefined)
              speech.submitAfterDictation((text) => void submit(selectedVerdict, text));
          }}
        >
          {pending ? gt("Submitting...") : gt("Submit review")}
        </Button>
      </div>
    </>
  );
}
