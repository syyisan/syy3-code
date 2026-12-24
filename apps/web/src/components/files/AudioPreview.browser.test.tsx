import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { AudioPreview, browserCanPlayAudio } from "./AudioPreview";

describe("browserCanPlayAudio", () => {
  it.each([
    { name: "voice.wav", mimeType: "audio/x-unknown-wave", playable: true },
    { name: "voice.wav", mimeType: "audio/wav", playable: true },
    { name: "voice.wav", mimeType: undefined, playable: true },
    { name: "voice.aiff", mimeType: "audio/x-unknown-aiff", playable: false },
    { name: "voice.bin", mimeType: "audio/x-unknown", playable: false },
  ])("reads $name declared as $mimeType: $playable", ({ name, mimeType, playable }) => {
    expect(browserCanPlayAudio({ name, ...(mimeType ? { mimeType } : {}) })).toBe(playable);
  });
});

describe("AudioPreview", () => {
  it("plays a paused compact audio chip from its renewed signed URL", async () => {
    const original =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    const renewed = `${original}#renewed`;
    const preview = (src: string) => (
      <AudioPreview compact name="clip.wav" src={src} revision="clip-v1" />
    );
    await using screen = await render(preview(original));
    const audio = screen.container.querySelector("audio")!;
    await act(() => audio.dispatchEvent(new Event("loadedmetadata")));
    await screen.rerender(preview(renewed));
    const play = vi.spyOn(audio, "play").mockResolvedValue();
    await screen.getByRole("button", { name: "Play clip.wav" }).click();
    expect(play).toHaveBeenCalledOnce();
    expect(audio.getAttribute("src")).toBe(renewed);
  });

  it("cancels the metadata request when an audio chip closes", async () => {
    const session = cdp();
    const paused = vi.fn<(event: { networkId?: string }) => void>();
    const failed = vi.fn();
    session.on("Fetch.requestPaused", paused);
    session.on("Network.loadingFailed", failed);
    await session.send("Network.enable");
    try {
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/pending-audio.mp3" }] });
      await using screen = await render(
        <StrictMode>
          <AudioPreview src="/pending-audio.mp3" name="pending-audio.mp3" compact />
        </StrictMode>,
      );
      await vi.waitFor(() => expect(paused).toHaveBeenCalledTimes(1));
      const requestId = paused.mock.calls[0]![0].networkId;
      expect(requestId).toBeDefined();
      await screen.unmount();
      await vi.waitFor(() =>
        expect(failed).toHaveBeenCalledWith(expect.objectContaining({ requestId, canceled: true })),
      );
    } finally {
      session.off("Fetch.requestPaused", paused);
      session.off("Network.loadingFailed", failed);
      await session.send("Fetch.disable");
      await session.send("Network.disable");
    }
  });
});
