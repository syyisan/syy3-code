import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
  countPreparingComposerImages,
} from "../chat/preparingComposerImages";
import { toastManager } from "../ui/toast";
import { placeLinkedPrompt } from "./linkedPrompt";

vi.mock("../ui/toast", () => ({ toastManager: { add: vi.fn(() => "toast"), close: vi.fn() } }));
vi.mock("~/lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const threadId = ThreadId.make("thread-1");
const threadRef = scopeThreadRef(environmentId, threadId);
const draftId = DraftId.make("draft-1");
const linked = { text: "linked prompt", hiddenCharacters: 0 };

function preparingImage() {
  const file = new File(["image bytes"], "shot.png", { type: "image/png" });
  return { id: "shot", name: file.name, file, hidden: false };
}

beforeEach(() => {
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

describe("placeLinkedPrompt", () => {
  it("asks before replacing an image the thread's draft is still preparing", () => {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        scopeProjectRef(environmentId, ProjectId.make("project-1")),
        draftId,
        {
          threadId,
        },
      );
    addPreparingComposerImages(draftId, [preparingImage()]);

    placeLinkedPrompt(threadRef, linked);

    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe("");
    const ask = vi.mocked(toastManager.add).mock.calls.at(-1)?.[0];
    expect(ask?.actionProps?.children).toBe("Replace draft");

    ask?.actionProps?.onClick?.({} as never);
    expect(countPreparingComposerImages(draftId)).toBe(0);
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(linked.text);
  });
});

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
