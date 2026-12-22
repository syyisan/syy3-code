import { describe, expect, it, vi } from "@effect/vitest";
import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "./workspaceFileDrop";

describe("splitTransferredFiles", () => {
  it("separates copied folders from files before attachment validation", () => {
    const folder = new File([], "photos.png");
    const emptyFile = new File([], "empty.txt");
    const image = new File(["image"], "photo.png", { type: "image/png" });

    expect(
      splitTransferredFiles({
        files: [folder, emptyFile, image],
        items: [
          {
            kind: "string",
            getAsFile: () => null,
            webkitGetAsEntry: () => null,
          },
          {
            kind: "file",
            getAsFile: () => folder,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
          {
            kind: "file",
            getAsFile: () => emptyFile,
            webkitGetAsEntry: () => ({ isDirectory: false }),
          },
          {
            kind: "file",
            getAsFile: () => image,
            webkitGetAsEntry: () => null,
          },
        ],
      }),
    ).toEqual({ files: [emptyFile, image], folders: [folder], unreadyImages: 0 });
  });

  it("ignores clipboard file items that cannot provide a file", () => {
    expect(
      splitTransferredFiles({
        files: [],
        items: [
          {
            kind: "file",
            getAsFile: () => null,
            webkitGetAsEntry: () => ({ isDirectory: true }),
          },
          {
            kind: "file",
            type: "image/png",
            getAsFile: () => null,
            webkitGetAsEntry: () => null,
          },
        ],
      }),
    ).toEqual({ files: [], folders: [], unreadyImages: 1 });
  });

  it("reports a dropped image that has not arrived, and still adds the files beside it", () => {
    const addFiles = vi.fn();
    const onUnreadyImages = vi.fn();
    const file = new File(["notes"], "notes.txt", { type: "text/plain" });
    const item = (type: string, value: File | null) => ({
      kind: "file",
      type,
      getAsFile: () => value,
      webkitGetAsEntry: () => null,
    });
    makeWorkspaceFileDropHandlers({
      setDragActive: () => {},
      addFiles,
      addFolders: () => {},
      onUnreadyImages,
    }).onDrop({
      dataTransfer: {
        types: ["Files"],
        files: [],
        items: [item("image/png", null), item("text/plain", file)],
      },
      preventDefault: () => {},
    } as never);
    expect(addFiles).toHaveBeenCalledWith([file]);
    expect(onUnreadyImages).toHaveBeenCalledWith(1);
  });
});
