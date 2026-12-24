import { describe, expect, it } from "vite-plus/test";

import { isCommentSubmitShortcut } from "./commentSubmitShortcut";

const enter = { key: "Enter", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };

describe("isCommentSubmitShortcut", () => {
  it.each([
    ["Ctrl+Enter", { ctrlKey: true }, true],
    ["Cmd+Enter", { metaKey: true }, true],
    ["Ctrl+Shift+Enter", { ctrlKey: true, shiftKey: true }, false],
    ["Cmd+Alt+Enter", { metaKey: true, altKey: true }, false],
    ["Enter", {}, false],
  ])("%s", (_name, keys, submits) => {
    expect(isCommentSubmitShortcut({ ...enter, ...keys }, "text", false)).toBe(submits);
  });
});
