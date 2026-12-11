import { describe, expect, it } from "vite-plus/test";

import { browserCanPlayAudio } from "./AudioPreview";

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
