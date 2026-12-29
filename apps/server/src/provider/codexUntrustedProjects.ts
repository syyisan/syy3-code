// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

export type CodexProjectTrust = Readonly<Record<string, { readonly trust_level: "untrusted" }>>;

const VERBATIM = "\\\\?\\";
const VERBATIM_UNC = /^\\\\\?\\unc\\/i;

const withoutVerbatim = (folder: string) =>
  VERBATIM_UNC.test(folder)
    ? `\\\\${folder.replace(VERBATIM_UNC, "")}`
    : folder.startsWith(VERBATIM)
      ? folder.slice(VERBATIM.length)
      : folder;

/**
 * Windows spellings Codex may look a folder up by. It lowercases ASCII letters and takes an exact
 * match before a case-insensitive one, so any other casing would lose to the user's own entry.
 */
const windowsTrustKeys = (folder: string) => {
  const plain = folder.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return [
    plain,
    plain.startsWith("\\\\") ? `${VERBATIM}unc\\${plain.slice(2)}` : `${VERBATIM}${plain}`,
  ];
};

/**
 * The `projects` config that keeps a folder untrusted for one thread, so Codex neither loads the
 * folder's config nor saves it as trusted. Codex also takes trust from a repository root above the
 * folder and from a link's target, so every parent is marked, and every parent of what each leads to.
 */
export const codexUntrustedProjects = Effect.fn("codexUntrustedProjects")(function* (cwd: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const windows = yield* HostProcess.isWindows;
  const path = windows ? NodePath.win32 : NodePath.posix;
  const normalize = (folder: string) =>
    windows ? path.resolve(withoutVerbatim(folder.replaceAll("/", "\\"))) : path.resolve(folder);
  const folders = new Set<string>();
  const pending = [normalize(cwd)];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    if (folders.has(folder)) continue;
    folders.add(folder);
    pending.push(
      path.dirname(folder),
      normalize(yield* fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder!))),
    );
  }
  return Object.fromEntries(
    Array.from(folders)
      .flatMap((folder) => (windows ? windowsTrustKeys(folder) : [folder]))
      .map((folder) => [folder, { trust_level: "untrusted" as const }]),
  ) satisfies CodexProjectTrust;
});
