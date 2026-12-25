// @effect-diagnostics nodeBuiltinImport:off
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

const keepNothing: RestoreAccessRights = async () => undefined;

const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const LABEL_SECURITY_INFORMATION = 0x10;
const SD_CONTROL_OFFSET = 2;
const SE_DACL_AUTO_INHERIT_REQ = 0x100;
const SE_DACL_AUTO_INHERITED = 0x400;

function makeWindowsCopy(koffi: typeof import("koffi")): CopyAccessRights {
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
  const write = (path: string, descriptor: Buffer) => {
    const request = Buffer.from(descriptor);
    const control = request.readUInt16LE(SD_CONTROL_OFFSET);
    // Windows drops the "inherited" mark of a list unless it is asked to keep it.
    if ((control & SE_DACL_AUTO_INHERITED) !== 0) {
      request.writeUInt16LE(control | SE_DACL_AUTO_INHERIT_REQ, SD_CONTROL_OFFSET);
    }
    return setFileSecurity(path, DACL_SECURITY_INFORMATION, request);
  };

  return async (from, to) => {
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
    const restore = async () => {
      await write(target, before);
    };
    if ((await write(target, wanted)) !== 0 && (await read(target, access))?.equals(wanted)) {
      return restore;
    }
    await restore();
    return null;
  };
}

const POSIX_ACL = "system.posix_acl_access";
// The kernel's own limit for one attribute.
const XATTR_SIZE_MAX = 64 * 1024;

function makeLinuxCopy(koffi: typeof import("koffi")): CopyAccessRights {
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

  return async (from, to) => {
    const [wanted, before] = await Promise.all([read(from), read(to)]);
    if (wanted.equals(before)) return keepNothing;
    if (wanted.length > 0) await setAttribute(to, POSIX_ACL, wanted, wanted.length, 0);
    // A folder's default list, which the file being replaced does not have.
    else await removeAttribute(to, POSIX_ACL);
    // Whoever may write in the folder may delete there, so nothing needs putting back.
    return (await read(to)).equals(wanted) ? keepNothing : null;
  };
}

export const CopyAccessRightsReference = Context.Reference<CopyAccessRights>(
  "t3/workspace/fileAccessRights/CopyAccessRights",
  {
    defaultValue: () => {
      const platform = HostProcess.Platform.defaultValue();
      if (platform !== "win32" && platform !== "linux") return async () => keepNothing;
      try {
        const koffi = requireForKoffi("koffi") as typeof import("koffi");
        return platform === "win32" ? makeWindowsCopy(koffi) : makeLinuxCopy(koffi);
      } catch {
        return async () => null;
      }
    },
  },
);
