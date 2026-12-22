import { expect, it } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../chat/preparingComposerImages";
import { placeLinkedPrompt } from "./linkedPrompt";

it("asks before placing a linked prompt in a draft whose only image is still preparing", () => {
  const draftId = DraftId.make("linked-prompt-preparing");
  const store = useComposerDraftStore.getState();
  const file = new File(["image"], "screenshot.png", { type: "image/png" });
  addPreparingComposerImages(draftId, [{ id: "preparing", name: file.name, file, hidden: false }]);
  const prompt = { text: "Linked prompt", hiddenCharacters: 0 };
  try {
    placeLinkedPrompt(draftId, prompt);
    expect(store.getComposerDraft(draftId)?.prompt ?? "").toBe("");
    cancelPreparingComposerImages(draftId);
    placeLinkedPrompt(draftId, prompt);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Linked prompt");
  } finally {
    cancelPreparingComposerImages(draftId);
    store.clearComposerContent(draftId);
  }
});
