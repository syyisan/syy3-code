import type { AssetUrlState } from "@t3tools/client-runtime/state/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { WorkspaceMutationIdContext } from "../chat/ChatMarkdownMedia";
import { InlineAudioPreview } from "./InlineAudioPreview";

const { useAssetUrlState } = vi.hoisted(() => ({ useAssetUrlState: vi.fn() }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: useAssetUrlState as never,
}));

it("loads a workspace recording again after a turn replaces it", async () => {
  const url = "http://media.test/clip.wav?token=same";
  const minted: Record<string, AssetUrlState> = {
    first: { _tag: "Success", url, expiresAt: 1, fileRevision: "one" },
    second: { _tag: "Success", url, expiresAt: 1, fileRevision: "two" },
  };
  useAssetUrlState.mockImplementation(
    (_environmentId: unknown, resource: unknown, revision?: string) =>
      resource === null
        ? { _tag: "Loading" }
        : minted[revision?.includes("second") ? "second" : "first"],
  );
  const chip = (workspaceMutationId: string) => (
    <WorkspaceMutationIdContext value={workspaceMutationId}>
      <InlineAudioPreview
        name="clip.wav"
        environmentId={EnvironmentId.make("env")}
        resource={{ _tag: "media-file", threadId: ThreadId.make("thread"), path: "/w/clip.wav" }}
      />
    </WorkspaceMutationIdContext>
  );
  // The URL loads nothing, and its error would swap the player for the failed chip.
  const ignoreError = (event: Event) => event.stopImmediatePropagation();
  document.addEventListener("error", ignoreError, true);
  onTestFinished(() => document.removeEventListener("error", ignoreError, true));
  await using screen = await render(chip("first"));
  const audio = () => screen.container.querySelector("audio");
  await vi.waitFor(() => expect(audio()?.getAttribute("src")).toContain(url));
  const before = audio();

  await screen.rerender(chip("first"));
  expect(audio()).toBe(before);

  await screen.rerender(chip("second"));
  expect(audio()).not.toBe(before);
  expect(audio()?.getAttribute("src")).toBe(`${url}&file-revision=two`);
});
