import { describe, expect, it } from "vite-plus/test";

import { isCommentCancelShortcut, isCommentSubmitShortcut } from "./commentSubmitShortcut";

const press = {
  key: "Enter",
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  repeat: false,
};

describe("isCommentSubmitShortcut", () => {
  it.each([
    ["Ctrl+Enter", { ctrlKey: true }, true],
    ["Cmd+Enter", { metaKey: true }, true],
    ["a held Ctrl+Enter", { ctrlKey: true, repeat: true }, true],
    ["Ctrl+Shift+Enter", { ctrlKey: true, shiftKey: true }, false],
    ["Cmd+Alt+Enter", { metaKey: true, altKey: true }, false],
    ["Enter", {}, false],
  ])("%s", (_name, keys, submits) => {
    expect(isCommentSubmitShortcut({ ...press, ...keys })).toBe(submits);
  });
});

describe("isCommentCancelShortcut", () => {
  it.each([
    ["Escape", {}, true],
    ["a held Escape", { repeat: true }, false],
    ["Shift+Escape", { shiftKey: true }, false],
  ])("%s", (_name, keys, cancels) => {
    expect(isCommentCancelShortcut({ ...press, key: "Escape", ...keys })).toBe(cancels);
  });
});
