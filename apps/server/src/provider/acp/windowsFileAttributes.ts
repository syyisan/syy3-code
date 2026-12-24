import * as NodeModule from "node:module";

import * as Context from "effect/Context";

const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

/**
 * Reads a path's Windows attributes without following it, which Node has no call for. Null when
 * they cannot be read.
 */
export const WindowsFileAttributes = Context.Reference<(path: string) => number | null>(
  "t3/provider/acp/windowsFileAttributes/WindowsFileAttributes",
  {
    defaultValue: () => {
      try {
        const koffi = requireForKoffi("koffi") as typeof import("koffi");
        const getFileAttributes = koffi
          .load("kernel32.dll")
          .func("__stdcall", "GetFileAttributesW", "uint32", ["str16"]);
        return (path) => {
          const attributes: unknown = getFileAttributes(path);
          return typeof attributes === "number" && attributes !== INVALID_FILE_ATTRIBUTES
            ? attributes
            : null;
        };
      } catch {
        return () => null;
      }
    },
  },
);

/** False for a link, a mount point or any other reparse point, and when nothing is known. */
export const isPlainWindowsDirectory = (attributes: number | null) =>
  attributes !== null &&
  (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 &&
  (attributes & FILE_ATTRIBUTE_REPARSE_POINT) === 0;
