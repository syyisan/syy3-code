import { FileTree } from "@pierre/trees";
import { expect, it } from "vite-plus/test";

it("clears a selection below a directory replaced by a file", () => {
  const tree = new FileTree({ paths: ["entry/child", "other/child"] });
  tree.getItem("entry/child")?.select();

  tree.resetPaths(["entry", "other/child"]);

  expect(tree.getItem("entry/child")).toBeNull();
  expect(tree.getItem("entry")).not.toBeNull();
});
