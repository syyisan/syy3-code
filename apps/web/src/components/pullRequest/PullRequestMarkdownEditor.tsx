import { T, useGT } from "gt-react";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  AuthSourceControlWriteScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { cn } from "~/lib/utils";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";

import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { isCommentCancelShortcut, isCommentSubmitShortcut } from "../diffs/commentSubmitShortcut";
import { Button } from "../ui/button";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { PullRequestMarkdown } from "./PullRequestMarkdown";
import {
  PullRequestMarkdownTextarea,
  type PullRequestCompletionScope,
} from "./PullRequestMarkdownTextarea";

export function PullRequestMarkdownEditor({
  value,
  base = value,
  current = value,
  cwd,
  environmentId,
  completionScope,
  threadRef = null,
  placeholder,
  label,
  saving,
  allowEmpty = false,
  autoFocus = true,
  className,
  onSave,
  onCancel,
  onDraftChange,
}: {
  /** What the editor opens with. */
  readonly value: string;
  /** The text on the host that `value` was edited from, when a kept draft reopens the editor. */
  readonly base?: string;
  /** The text on the host now, when `value` does not follow it. */
  readonly current?: string;
  readonly cwd: string;
  readonly environmentId: EnvironmentId;
  readonly completionScope: PullRequestCompletionScope | null;
  readonly threadRef?: ScopedThreadRef | null;
  readonly placeholder?: string | undefined;
  readonly label: string;
  readonly saving: boolean;
  readonly allowEmpty?: boolean;
  /** Off when the editor comes back by itself, so it does not take the keys typed elsewhere. */
  readonly autoFocus?: boolean;
  readonly className?: string | undefined;
  readonly onSave: (next: string) => void;
  readonly onCancel: () => void;
  /** Also reports the `base` to reopen the draft with. */
  readonly onDraftChange?: (next: string, base: string) => void;
}) {
  const gt = useGT();
  const canWriteSourceControl = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const [draft, setDraft] = useState(value);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [preview, setPreview] = useState(false);
  const [seed, setSeed] = useState(base);
  // The host's text can briefly be the one being saved, so a change counts once the save settles.
  const moved = !saving && seed !== current;
  if (moved && (draft === seed || draft === current)) {
    setSeed(current);
    setDraft(current);
  }
  const conflict = moved && draft !== seed && draft !== current;
  const empty = draft.trim().length === 0;
  const saveDisabled = !canWriteSourceControl || saving || conflict || (empty && !allowEmpty);

  return (
    <div
      className={cn("space-y-2", className)}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (isCommentSubmitShortcut(event)) {
          event.preventDefault();
          event.stopPropagation();
          if (
            !saveDisabled &&
            !event.repeat &&
            readEnvironmentScope(environmentId, AuthSourceControlWriteScope)
          )
            onSave(draft);
          return;
        }
        if (event.key !== "Escape" || saving) return;
        event.preventDefault();
        event.stopPropagation();
        if (isCommentCancelShortcut(event)) onCancel();
      }}
    >
      <ToggleGroup
        aria-label={gt("Markdown editor mode")}
        variant="segmented"
        value={[preview ? "preview" : "write"]}
        disabled={saving}
        onValueChange={(next) => {
          const mode = next[0];
          if (mode === "preview") setPreview(true);
          if (mode === "write") {
            flushSync(() => setPreview(false));
            textarea.current?.focus();
          }
        }}
      >
        <Toggle value="write">
          <T context="verb, markdown editor mode">Write</T>
        </Toggle>
        <Toggle value="preview">
          <T context="markdown editor mode">Preview</T>
        </Toggle>
      </ToggleGroup>
      {preview ? (
        <div className="rounded-lg border border-border/60 px-3 py-2">
          {empty ? (
            <p className="text-xs text-muted-foreground">
              <T>Nothing to preview.</T>
            </p>
          ) : (
            <PullRequestMarkdown
              text={draft}
              cwd={cwd}
              environmentId={environmentId}
              threadRef={threadRef}
            />
          )}
        </div>
      ) : null}
      {/* Keep the selection and native undo stack while previewing. */}
      <div hidden={preview}>
        <PullRequestMarkdownTextarea
          ref={textarea}
          autoFocus={autoFocus}
          disabled={saving}
          completionScope={completionScope}
          value={draft}
          rows={6}
          placeholder={placeholder}
          aria-label={label}
          onValueChange={(next) => {
            setDraft(next);
            onDraftChange?.(next, seed);
          }}
        />
      </div>
      {conflict ? (
        <Alert variant="warning" size="compact">
          <AlertTitle>
            <T>This text changed while you were editing</T>
          </AlertTitle>
          <AlertDescription>
            <T>Saving your draft replaces the new text:</T>
            <pre className="max-h-40 overflow-y-auto font-sans whitespace-pre-wrap wrap-anywhere">
              {current.trim().length > 0 ? current : gt("(empty)")}
            </pre>
            <div className="flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  setSeed(current);
                  onDraftChange?.(draft, current);
                }}
              >
                <T>Keep my draft</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  setSeed(current);
                  setDraft(current);
                  onDraftChange?.(current, current);
                }}
              >
                <T>Discard my draft and use the new text</T>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button size="xs" variant="ghost" disabled={saving} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={saveDisabled}
          onClick={() => {
            if (saveDisabled || !readEnvironmentScope(environmentId, AuthSourceControlWriteScope))
              return;
            onSave(draft);
          }}
        >
          {saving ? gt("Saving...") : gt("Save")}
        </Button>
      </div>
    </div>
  );
}
