import { describe, expect, it } from "vite-plus/test";

import { prepareVideoFirstFrame } from "./videoFirstFrame";

type PreviewVideo = Parameters<typeof prepareVideoFirstFrame>[0];

/** The positions the video was asked to seek to, for a player that has only its metadata. */
function seeksOf(overrides: Partial<PreviewVideo>) {
  const seeks: number[] = [];
  prepareVideoFirstFrame({
    autoplay: false,
    paused: true,
    seeking: false,
    duration: 5,
    readyState: 1,
    played: { length: 0, start: () => 0, end: () => 0 },
    src: "https://environment.test/api/assets/signed/video.mp4?signature=example",
    ...overrides,
    get currentTime() {
      return 0;
    },
    set currentTime(position) {
      seeks.push(position);
    },
  });
  return seeks;
}

describe("prepareVideoFirstFrame", () => {
  it.each([
    ["video.mp4#t=0,4", []],
    ["video.mp4#xywh=0,0,100,100&%74=3", []],
    ["video%23t=3.mp4", [0]],
  ])("distinguishes temporal fragments from encoded filename hashes: %s", (path, seeks) => {
    expect(seeksOf({ src: `https://environment.test/${path}` })).toEqual(seeks);
  });

  it("leaves a player that already shows a frame alone", () => {
    expect(seeksOf({ readyState: 2 })).toEqual([]);
  });
});
