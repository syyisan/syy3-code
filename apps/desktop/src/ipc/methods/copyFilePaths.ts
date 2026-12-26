// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { NT_PATH_PATTERN, walkToForeignShare } from "@t3tools/shared/foreignShareLinks";
import { isNetworkPath } from "@t3tools/shared/path";

// Explorer cannot paste a file whose whole path is longer.
const MAX_WINDOWS_PATH = 259;

/**
 * One path segment this OS accepts, for a file in `directory`. A remote environment chose the name,
 * so it is untrusted.
 */
export function copiedFileName(name: string, platform: NodeJS.Platform, directory: string): string {
  const windows = platform === "win32";
  // On Windows, one byte is left for the prefix below. A name never has more UTF-16 units than bytes.
  const maxBytes = windows
    ? Math.min(254, Math.max(64, MAX_WINDOWS_PATH - directory.length - 2))
    : 255;
  const safe = name
    // Invisible direction marks can make "exe.png" out of "gnp.exe". Emoji and Persian need joiners.
    .replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}]/gu, "_")
    .replace(windows ? /[<>:"/\\|?*]/g : /\//g, "_");
  const extension = /\.[^.]{1,32}$/.exec(safe)?.[0] ?? "";
  const stem = Array.from(safe.slice(0, safe.length - extension.length));
  while (stem.length > 0 && Buffer.byteLength(stem.join("") + extension) > maxBytes) stem.pop();
  let short = stem.join("") + extension;
  if (windows) {
    // Windows drops trailing dots and spaces, and device names stay reserved with an extension.
    short = short
      .replace(/[. ]+$/, "")
      .replace(/^(?=(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[\d¹²³]) *(?:\.|$))/i, "_");
  }
  return /^\.{0,2}$/.test(short) ? "file" : short;
}

/** Like the server's asset rules: reads links without following them, before Windows can sign in. */
async function leadsToShare(file: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== "win32") return false;
  if (NT_PATH_PATTERN.test(file)) return true;
  const target = NodePath.resolve(file);
  const walk = walkToForeignShare({
    path: NodePath,
    from: NodePath.parse(target).root,
    target,
    trustedRoots: [],
  });
  let step = walk.next();
  while (!step.done) {
    const info = await NodeFSP.lstat(step.value);
    step = walk.next(info.isSymbolicLink() ? await NodeFSP.readlink(step.value) : null);
  }
  return step.value !== null;
}

/**
 * The real path of a regular file on this computer, or null to leave the request to the
 * environment's server. State files go through AssetAccess, which applies the server's internal
 * path checks to databases, secrets, and other protected files.
 */
export async function hostFileOutsideState(
  requested: string,
  stateDir: string,
  platform: NodeJS.Platform,
): Promise<string | null> {
  // Resolving a network path makes Windows sign in to its host; the server decides on those.
  if (!NodePath.isAbsolute(requested) || isNetworkPath(requested)) return null;
  try {
    if (await leadsToShare(requested, platform)) return null;
    const [file, state] = await Promise.all([
      NodeFSP.realpath(requested),
      NodeFSP.realpath(stateDir),
    ]);
    const isState = file.startsWith(state + NodePath.sep);
    return !isState && (await NodeFSP.stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}
