import {
  pastedSecretReferenceFiles,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import { useGT, useMessages } from "gt-react";
import { LockIcon, TriangleAlertIcon } from "lucide-react";
import { ContextChip, ContextChipLabel } from "../ContextChip";
import { useSavedSecretExpired } from "./savedSecretTimes";

export function SavedSecretChip({ name, copyMarkdown }: { name: string; copyMarkdown?: string }) {
  const messages = useMessages();
  return (
    <ContextChip
      data-markdown-copy={copyMarkdown}
      className={copyMarkdown ? "select-all" : undefined}
      title={secretRequestPrivacyNote({ delivery: "file" }, messages)}
    >
      <LockIcon aria-hidden className="text-success" />
      <ContextChipLabel>{name}</ContextChipLabel>
    </ContextChip>
  );
}

/** A saved key in a message not sent yet: past its 24 hours the agent would find no file. */
export function DraftSecretChip({ name, source }: { name: string; source: string }) {
  const gt = useGT();
  const expired = useSavedSecretExpired(pastedSecretReferenceFiles(source).map((ref) => ref.file));
  if (!expired) return <SavedSecretChip name={name} />;
  return (
    <ContextChip
      title={gt("This key was deleted after 24 hours. Remove it and add the key again.")}
    >
      <TriangleAlertIcon aria-hidden className="text-warning-foreground" />
      <ContextChipLabel>{gt("{name} (expired)", { name })}</ContextChipLabel>
    </ContextChip>
  );
}
