// @effect-diagnostics nodeBuiltinImport:off - stands in for Windows' own files on every platform.
import { assert, beforeEach, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as NodePath from "node:path";
import { vi } from "vite-plus/test";

import { acpPermissionDisposition } from "./clientPolicy.ts";

const disk = vi.hoisted(() => ({
  /** Each entry's link text, or null for a plain file or folder. */
  entries: {
    "C:\\work": null,
    "C:\\work\\src": null,
    "C:\\work\\evil": "\\\\attacker.test\\s",
    "C:\\work\\evil.ts": "\\\\attacker.test\\s\\a.ts",
    "C:\\work\\inside": "C:\\work\\src",
    // A relative link in the folder `opened` leads to starts from there, not from `opened`.
    "C:\\opened": "C:\\deep\\real",
    "C:\\deep": null,
    "C:\\deep\\real": null,
    "C:\\deep\\real\\src": null,
    "C:\\deep\\real\\around": "..\\real\\src",
    "C:\\real": "\\\\attacker.test\\s",
    "\\\\nas.test\\team\\repo": null,
    "\\\\nas.test\\team\\repo\\evil": "\\\\attacker.test\\s",
  } as Record<string, string | null>,
  /** Every path opened on a share, which Windows signs in to. */
  contacted: [] as Array<string>,
}));

vi.mock("node:path", async (importOriginal) => {
  const { win32 } = await importOriginal<typeof NodePath>();
  return { ...win32, default: win32 };
});

vi.mock("node:fs", async (importOriginal) => {
  const { win32 } = await vi.importActual<typeof NodePath>("node:path");
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const plain = (target: string) => target.replace(/^\\\\\?\\(?=[A-Za-z]:)/, "");
  /** Opens a path as Windows does: links are followed, also for a stream of one. */
  const open = (target: string): string => {
    if (target.startsWith("\\??\\")) {
      disk.contacted.push(target);
      throw missing();
    }
    const { root } = win32.parse(target);
    let current = root;
    for (const segment of target.slice(root.length).split("\\").filter(Boolean)) {
      const [name = "", ...stream] = segment.split(":");
      const entry = win32.join(current, name);
      if (/^\\\\(?!nas\.test\\)/.test(entry)) {
        disk.contacted.push(entry);
        throw missing();
      }
      const link = disk.entries[entry];
      if (link === undefined) throw missing();
      current = [link === null ? entry : open(win32.resolve(current, link)), ...stream].join(":");
    }
    return current;
  };
  /** What is at a path itself: only the folders on the way to it are followed. */
  const look = (target: string) => {
    const written = plain(target);
    const { root, dir, base } = win32.parse(written);
    return written === root ? null : disk.entries[win32.join(open(dir), base)];
  };
  const realpathSync = Object.assign((target: string) => open(plain(target)), {
    native: (target: string) => open(plain(target)),
  });
  const lstatSync = (target: string, options?: { readonly throwIfNoEntry?: boolean }) => {
    try {
      const found = look(target);
      if (found !== undefined) return { isSymbolicLink: () => found !== null };
    } catch {
      // A folder on the way is missing.
    }
    if (options?.throwIfNoEntry === false) return undefined;
    throw missing();
  };
  const readlinkSync = look;
  const fake = { ...(await importOriginal<object>()), realpathSync, lstatSync, readlinkSync };
  return { ...fake, default: fake };
});

beforeEach(() => {
  vi.spyOn(HostProcess.Platform, "defaultValue").mockReturnValue("win32");
  disk.contacted.length = 0;
});

it("decides a Windows path without opening another share", () => {
  for (const [target, cwd, allowed] of [
    ["src\\new.ts", "C:\\work", true],
    ["C:\\work\\src\\new.ts", "C:\\work", true],
    ["\\\\?\\C:\\work\\src\\new.ts", "C:\\work", true],
    ["inside\\new.ts", "C:\\work", true],
    ["src\\..\\new.ts", "C:\\work", true],
    ["new.ts", "\\\\nas.test\\team\\repo", true],
    ["around\\new.ts", "C:\\opened", true],
    ["evil\\new.ts", "C:\\work", false],
    ["src\\..\\evil\\new.ts", "C:\\work", false],
    ["evil\\..\\new.ts", "C:\\work", false],
    ["evil\\new\\..\\..\\new.ts", "C:\\work", false],
    ["evil.ts", "C:\\work", false],
    ["C:\\work\\evil.ts:stream", "C:\\work", false],
    ["C:\\work\\evil:stream\\new.ts", "C:\\work", false],
    ["C:\\work\\evil:stream\\..\\new.ts", "C:\\work", false],
    ["\\\\nas.test\\team\\repo\\evil:stream", "\\\\nas.test\\team\\repo", false],
    ["evil\\new.ts", "\\\\nas.test\\team\\repo", false],
    ["\\\\attacker.test\\s\\new.ts", "C:\\work", false],
    ["\\\\attacker.test\\s\\..\\new.ts", "C:\\work", false],
    ["//attacker.test/s/new.ts", "C:\\work", false],
    ["\\\\?\\UNC\\attacker.test\\s\\new.ts", "C:\\work", false],
    ["\\??\\UNC\\attacker.test\\s\\new.ts", "C:\\work", false],
  ] as const) {
    const request = {
      options: [],
      sessionId: "session",
      toolCall: { kind: "edit", locations: [{ path: target }], toolCallId: "edit" },
    } as const;
    for (const [policy, refused] of [
      [{ runtimeMode: "auto-accept-edits", cwd }, "ask"],
      [
        {
          runtimeMode: "full-access",
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: { type: "workspaceWrite", writableRoots: [] },
        },
        "deny",
      ],
    ] as const) {
      assert.equal(acpPermissionDisposition(policy, request), allowed ? "allow" : refused, target);
      assert.deepEqual(disk.contacted, [], target);
    }
  }
});
