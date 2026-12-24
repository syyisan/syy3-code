import { expect, it } from "vite-plus/test";
import { loneImageFrameSize } from "./TimelineUserMessageRow.logic";

it.each([
  ["a screenshot", { width: 1920, height: 1080 }, { width: (192 * 1920) / 1080, height: 192 }],
  ["a small image", { width: 100, height: 40 }, { width: 100, height: 40 }],
  ["a tall sliver", { width: 40, height: 4000 }, { width: 24, height: 192 }],
  ["a thin small image", { width: 4, height: 100 }, { width: 4, height: 100 }],
])("frames %s", (_name, natural, frame) => {
  expect(loneImageFrameSize(natural)).toEqual(frame);
});
