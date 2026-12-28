import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { hasPendingKeys } from "./pendingKeys";
import { toastManager } from "../ui/toast";
import { invalidatePendingSubmit } from "./preparingComposerImages";

// Count per draft so overlapping pastes cannot release each other and strand chips.
class PendingDraftWork {
  private readonly counts = new Map<string, number>();
  private readonly skillTextReads = new Set<string>();

  begin(draftKey: string): void {
    this.counts.set(draftKey, (this.counts.get(draftKey) ?? 0) + 1);
  }

  end(draftKey: string): void {
    const remaining = (this.counts.get(draftKey) ?? 0) - 1;
    if (remaining > 0) this.counts.set(draftKey, remaining);
    else this.counts.delete(draftKey);
  }

  /** Holds the draft while `stage` runs, and drops a waiting submit when it stages nothing. */
  async stageAttachment(draftKey: string, stage: () => Promise<boolean>): Promise<boolean> {
    this.begin(draftKey);
    const staged = await stage().catch(() => false);
    if (!staged) invalidatePendingSubmit(draftKey);
    this.end(draftKey);
    return staged;
  }

  /** A `:skill-name` read holds the send like an import, but leaves no chip to wait on. */
  async readSkillText(draftKey: string, read: () => Promise<void>) {
    this.begin(draftKey);
    this.skillTextReads.add(draftKey);
    try {
      await read();
    } finally {
      this.skillTextReads.delete(draftKey);
      this.end(draftKey);
    }
  }

  readingSkillText(draftKey: string): boolean {
    return this.skillTextReads.has(draftKey);
  }

  has(draftKey: string): boolean {
    return (this.counts.get(draftKey) ?? 0) > 0;
  }
}

// Keep claims across composer remounts.
export const pendingDraftWork = new PendingDraftWork();

export function notifyIfDraftWorkPending(draftKey: string, resolve: MessageResolver): boolean {
  if (hasPendingKeys(draftKey)) {
    toastManager.add({
      type: "info",
      title: resolve(msg("Secure or remove pending keys before sending.")),
    });
    return true;
  }
  if (!pendingDraftWork.has(draftKey)) return false;
  toastManager.add(
    pendingDraftWork.readingSkillText(draftKey)
      ? {
          type: "info",
          title: resolve(msg("Still inserting skill instructions into this message.")),
          description: resolve(msg("Send again once they appear in the draft.")),
        }
      : {
          type: "info",
          title: resolve(msg("Still bringing attached context into this message.")),
          description: resolve(msg("Send again once its chip resolves.")),
        },
  );
  return true;
}

/** Says why nothing was sent: the text still being dictated would lose the draft it lands in. */
export function notifyVoiceInputHoldsSend(resolve: MessageResolver): void {
  toastManager.add({
    id: "voice-input-holds-send",
    type: "info",
    title: resolve(msg("Finish voice input")),
  });
}
