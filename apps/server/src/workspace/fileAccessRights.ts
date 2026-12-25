// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - these promises run outside the Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

/** Puts back the rights the file had before they were copied onto it. */
export type RestoreAccessRights = () => Promise<void>;

/**
 * Gives `to` the access list of `from`, which Node has no call for. Null, whatever `to` has by
 * then, when the two are not known to grant the same.
 */
export type CopyAccessRights = (from: string, to: string) => Promise<RestoreAccessRights | null>;

export interface FileAccessRights {
  readonly copy: CopyAccessRights;
  /** Leaves a file to its owner alone. False when that is not known to have worked. */
  readonly restrictToOwner: (path: string) => Promise<boolean>;
}

/** `abandoned` turns true once nobody waits: the file may be in other use, so nothing is written. */
interface NativeAccessRights {
  readonly copy: (
    from: string,
    to: string,
    abandoned: () => boolean,
  ) => Promise<RestoreAccessRights | null>;
  readonly restrictToOwner: (path: string, abandoned: () => boolean) => Promise<boolean>;
}

// Koffi refuses a call when 256 are running or waiting, and one call can hang with its network share.
const MAX_RUNNING = 4;
const MAX_WAIT_MS = 5_000;

/** Runs a few at a time. One that fails, or is not done in time, counts as not possible. */
export function limitAccessRights(native: NativeAccessRights): FileAccessRights {
  let running = 0;
  const waiting = new Set<() => void>();
  const run = <A>(work: (abandoned: () => boolean) => Promise<A>, otherwise: A): Promise<A> =>
    new Promise((resolve) => {
      let abandoned = false;
      const start = () => {
        waiting.delete(start);
        running += 1;
        void (async () => work(() => abandoned))()
          .catch(() => otherwise)
          .then((result) => {
            clearTimeout(timer);
            running -= 1;
            for (const next of waiting) {
              next();
              break;
            }
            resolve(result);
          });
      };
      const timer = setTimeout(() => {
        abandoned = true;
        waiting.delete(start);
        resolve(otherwise);
      }, MAX_WAIT_MS);
      if (running < MAX_RUNNING) start();
      else waiting.add(start);
    });
  return {
    copy: async (from, to) => {
      const restore = await run((abandoned) => native.copy(from, to, abandoned), null);
      return restore && (() => run(restore, undefined));
    },
    restrictToOwner: (path) => run((abandoned) => native.restrictToOwner(path, abandoned), false),
  };
}

const keepNothing: RestoreAccessRights = async () => undefined;
// Mode 0600 at creation is enough where files have a mode, also over a folder's default list.
const modeRestricts = async () => true;

const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const LABEL_SECURITY_INFORMATION = 0x10;
const SD_CONTROL_OFFSET = 2;
const SE_DACL_AUTO_INHERIT_REQ = 0x100;
const SE_DACL_AUTO_INHERITED = 0x400;
const SE_DACL_PROTECTED = 0x1000;

// One entry: everything for S-1-3-4, whoever owns the file.
const OWNER_ONLY_LIST = Buffer.from(
  "02001c0001000000" + "00001400ff011f00" + "010100000000000304000000",
  "hex",
);
// A self-relative descriptor that has this list and takes nothing from the folder.
const OWNER_ONLY = Buffer.concat([
  Buffer.from("01000490" + "00000000" + "00000000" + "00000000" + "14000000", "hex"),
  OWNER_ONLY_LIST,
]);

function makeWindowsRights(koffi: typeof import("koffi")): NativeAccessRights {
  const advapi32 = koffi.load("advapi32.dll");
  const getFileSecurity = NodeUtil.promisify(
    advapi32.func("__stdcall", "GetFileSecurityW", "int", [
      "str16",
      "uint32",
      "void *",
      "uint32",
      "void *",
    ]).async,
  ) as (...args: ReadonlyArray<unknown>) => Promise<number>;
  const setFileSecurity = NodeUtil.promisify(
    advapi32.func("__stdcall", "SetFileSecurityW", "int", ["str16", "uint32", "void *"]).async,
  ) as (...args: ReadonlyArray<unknown>) => Promise<number>;

  const read = async (path: string, information: number): Promise<Buffer | null> => {
    const needed = Buffer.alloc(4);
    let descriptor = Buffer.alloc(4096);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const ok = await getFileSecurity(path, information, descriptor, descriptor.length, needed);
      const length = needed.readUInt32LE();
      if (ok !== 0) return descriptor.subarray(0, length);
      if (length <= descriptor.length) return null;
      descriptor = Buffer.alloc(length);
    }
    return null;
  };
  const write = async (path: string, descriptor: Buffer) => {
    const request = Buffer.from(descriptor);
    const control = request.readUInt16LE(SD_CONTROL_OFFSET);
    // Windows drops the "inherited" mark of a list unless it is asked to keep it.
    if ((control & SE_DACL_AUTO_INHERITED) !== 0) {
      request.writeUInt16LE(control | SE_DACL_AUTO_INHERIT_REQ, SD_CONTROL_OFFSET);
    }
    const ok = await setFileSecurity(path, DACL_SECURITY_INFORMATION, request);
    // Read after the call, so that the buffer Windows is given lives until it is done.
    return ok !== 0 && request.length > 0;
  };

  const copy: NativeAccessRights["copy"] = async (from, to, abandoned) => {
    const source = NodePath.toNamespacedPath(from);
    const target = NodePath.toNamespacedPath(to);
    const access = DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION;
    const [owner, wanted, targetOwner, before] = await Promise.all([
      read(source, OWNER_SECURITY_INFORMATION),
      read(source, access),
      read(target, OWNER_SECURITY_INFORMATION),
      read(target, access),
    ]);
    // The owner can always change the list, and only an administrator can give a file away.
    if (owner === null || targetOwner === null || !owner.equals(targetOwner)) return null;
    if (wanted === null || before === null) return null;
    if (wanted.equals(before)) return keepNothing;
    if (abandoned()) return null;
    const restore = async () => {
      await write(target, before);
    };
    if ((await write(target, wanted)) && (await read(target, access))?.equals(wanted)) {
      return restore;
    }
    if (!abandoned()) await restore();
    return null;
  };
  const restrictToOwner: NativeAccessRights["restrictToOwner"] = async (path, abandoned) => {
    const target = NodePath.toNamespacedPath(path);
    if (abandoned() || !(await write(target, OWNER_ONLY))) return false;
    const now = await read(target, DACL_SECURITY_INFORMATION);
    return (
      now !== null &&
      (now.readUInt16LE(SD_CONTROL_OFFSET) & SE_DACL_PROTECTED) !== 0 &&
      now.includes(OWNER_ONLY_LIST)
    );
  };
  return { copy, restrictToOwner };
}

const POSIX_ACL = "system.posix_acl_access";
// The kernel's own limit for one attribute.
const XATTR_SIZE_MAX = 64 * 1024;

function makeLinuxRights(koffi: typeof import("koffi")): NativeAccessRights {
  const libc = koffi.load(null);
  const getAttribute = NodeUtil.promisify(
    libc.func("intptr_t lgetxattr(const char *path, const char *name, void *value, size_t size)")
      .async,
  ) as (...args: ReadonlyArray<unknown>) => Promise<number>;
  const setAttribute = NodeUtil.promisify(
    libc.func(
      "int lsetxattr(const char *path, const char *name, const void *value, size_t size, int flags)",
    ).async,
  ) as (...args: ReadonlyArray<unknown>) => Promise<number>;
  const removeAttribute = NodeUtil.promisify(
    libc.func("int lremovexattr(const char *path, const char *name)").async,
  ) as (...args: ReadonlyArray<unknown>) => Promise<number>;

  // Empty without a list beyond the mode, and on a drive that has none.
  const read = async (path: string): Promise<Buffer> => {
    const value = Buffer.alloc(XATTR_SIZE_MAX);
    const length = await getAttribute(path, POSIX_ACL, value, value.length);
    return value.subarray(0, Math.max(0, length));
  };

  const copy: NativeAccessRights["copy"] = async (from, to, abandoned) => {
    const [wanted, before] = await Promise.all([read(from), read(to)]);
    if (wanted.equals(before)) return keepNothing;
    if (abandoned()) return null;
    if (wanted.length > 0) await setAttribute(to, POSIX_ACL, wanted, wanted.length, 0);
    // A folder's default list, which the file being replaced does not have.
    else await removeAttribute(to, POSIX_ACL);
    // Whoever may write in the folder may delete there, so nothing needs putting back.
    return (await read(to)).equals(wanted) ? keepNothing : null;
  };
  return { copy, restrictToOwner: modeRestricts };
}

export const FileAccessRights = Context.Reference<FileAccessRights>(
  "t3/workspace/fileAccessRights/FileAccessRights",
  {
    defaultValue: () => {
      const platform = HostProcess.Platform.defaultValue();
      if (platform !== "win32" && platform !== "linux") {
        return { copy: async () => keepNothing, restrictToOwner: modeRestricts };
      }
      try {
        const koffi = requireForKoffi("koffi") as typeof import("koffi");
        return limitAccessRights(
          platform === "win32" ? makeWindowsRights(koffi) : makeLinuxRights(koffi),
        );
      } catch {
        return { copy: async () => null, restrictToOwner: async () => false };
      }
    },
  },
);
