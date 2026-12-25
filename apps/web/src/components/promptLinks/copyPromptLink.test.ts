import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { toastManager } from "../ui/toast";
import { composerPromptLink, copyPromptLink, promptLinkFor } from "./copyPromptLink";

it("reports a prompt link that could not be built", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  await copyPromptLink(null);
  expect(add).toHaveBeenCalledOnce();
  expect(add.mock.calls[0]?.[0]).toMatchObject({
    type: "error",
    title: "Could not copy the prompt link",
  });
});

describe("composerPromptLink", () => {
  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const image = formatComposerContextReference({
      kind: "image",
      contextId: "image_abc" as ComposerContextId,
      label: "screenshot.png",
    });
    useComposerDraftStore.getState().setPrompt(target, `Why does ${image} look wrong?`);

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    expect(new URL(link!).searchParams.get("prompt")).toBe("Why does screenshot.png look wrong?");
  });
});

describe("promptLinkFor", () => {
  it("offers no link for a prompt of only hidden characters, which the receiver rejects", () => {
    expect(promptLinkFor("\u200B")).toBeNull();
    expect(promptLinkFor(" \u200B\u2060 ")).toBeNull();
  });

  it("still offers a link for visible text mixed with hidden characters", () => {
    const mixed = promptLinkFor("Fix\u200B the bug");
    expect(parseNewThreadLink(new URL(mixed!).search)).toMatchObject({
      ok: true,
      value: { prompt: { text: "Fix the bug", hiddenCharacters: 1 } },
    });
  });
});
