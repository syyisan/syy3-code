// @effect-diagnostics nodeBuiltinImport:off - A synchronous digest keeps the signature check simple.
import * as NodeCrypto from "node:crypto";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { APP_NAME } from "./appIdentity.ts";

/** Apart from the hidden URL handler's entry, which every launch rewrites. */
export const LAUNCHER_ENTRY_FILE = `${APP_NAME}-launcher.desktop`;
export const LAUNCHER_HOME_KEY = "X-Syy3code-Home";
const LAUNCHER_SIGNATURE_KEY = "X-Syy3code-Signature";

export const APPIMAGE_URL_HANDLER_COMMENT =
  "# Written by syy3code: opens links in the AppImage without mounting it again.";

const unescapeString = (value: string): string =>
  value.replace(/\\([\\snrt])/gu, (_, char: string) =>
    char === "s" ? " " : char === "n" ? "\n" : char === "r" ? "\r" : char === "t" ? "\t" : char,
  );

/** The keys of the `[Desktop Entry]` group; actions and other groups are not the app itself. */
export function parseDesktopEntry(content: string): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  let inGroup = false;
  for (const line of content.split(/\r?\n/u)) {
    if (line.startsWith("[")) {
      inGroup = line.trim() === "[Desktop Entry]";
      continue;
    }
    const pair = inGroup ? /^([A-Za-z0-9-]+)\s*=\s*(.*)$/u.exec(line) : null;
    if (pair) keys.set(pair[1]!, unescapeString(pair[2]!));
  }
  return keys;
}

export const signLauncherEntry = (body: string): string =>
  `${body}${LAUNCHER_SIGNATURE_KEY}=${NodeCrypto.createHash("sha256").update(body).digest("hex")}\n`;

export interface OwnLauncherEntry {
  readonly content: string;
  /** The AppImage it opens. */
  readonly target: string;
  readonly t3Home: Option.Option<string>;
}

/** The launcher entry as the app wrote it. An edited file, or a link, belongs to the user. */
export const readOwnLauncherEntry = Effect.fn("linuxDesktopFiles.readOwnLauncherEntry")(
  function* (entryPath: string) {
    const fs = yield* FileSystem.FileSystem;
    if (yield* fs.readLink(entryPath).pipe(Effect.isSuccess)) return Option.none();
    const content = yield* fs.readFileString(entryPath);
    const bodyLength = content.lastIndexOf(`${LAUNCHER_SIGNATURE_KEY}=`);
    if (bodyLength < 0 || signLauncherEntry(content.slice(0, bodyLength)) !== content) {
      return Option.none();
    }
    const keys = parseDesktopEntry(content);
    const target = keys.get("TryExec");
    if (target === undefined) return Option.none();
    return Option.some<OwnLauncherEntry>({
      content,
      target,
      t3Home: Option.fromUndefinedOr(keys.get(LAUNCHER_HOME_KEY)),
    });
  },
  Effect.orElseSucceed(() => Option.none<OwnLauncherEntry>()),
);

type Join = (...segments: ReadonlyArray<string>) => string;

const linkHandlerFolder = (applicationsDir: string, desktopEntryName: string, join: Join) =>
  join(applicationsDir, "..", desktopEntryName.replace(/\.desktop$/u, ""));

export const appImageUrlHandlerPath = (
  applicationsDir: string,
  desktopEntryName: string,
  join: Join,
): string => join(linkHandlerFolder(applicationsDir, desktopEntryName, join), "open-url");

// The .deb installs into "/opt/T3 Code (Beta)", so its entry names this symlink to the executable.
// A script here would not run from a home directory mounted noexec.
export const executableLinkPath = (
  applicationsDir: string,
  desktopEntryName: string,
  join: Join,
): string => join(linkHandlerFolder(applicationsDir, desktopEntryName, join), "t3code");

/** The app that a shell script written by the desktop app starts. */
export const readScriptApp = (script: string): string | undefined =>
  /^app='((?:[^']|'"'"')*)'$/mu.exec(script)?.[1]?.replaceAll(`'"'"'`, "'");

/** What the desktop app left for opening links, each with the app it starts. */
export const findLinkHandlerFiles = Effect.fn("linuxDesktopFiles.findLinkHandlerFiles")(function* (
  applicationsDir: string,
  desktopEntryName: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: Array<{ readonly path: string; readonly app: string }> = [];
  const handler = appImageUrlHandlerPath(applicationsDir, desktopEntryName, path.join);
  const script = (yield* fs.readLink(handler).pipe(Effect.isSuccess))
    ? ""
    : yield* fs.readFileString(handler).pipe(Effect.orElseSucceed(() => ""));
  const app = readScriptApp(script);
  if (script.includes(`${APPIMAGE_URL_HANDLER_COMMENT}\n`) && app !== undefined) {
    found.push({ path: handler, app });
  }
  // Read, not checked for existence: the link outlives the app it leads to.
  const link = executableLinkPath(applicationsDir, desktopEntryName, path.join);
  const executable = yield* fs.readLink(link).pipe(Effect.option);
  if (Option.isSome(executable) && path.isAbsolute(executable.value))
    found.push({ path: link, app: executable.value });
  return found;
});

/** `files`, or their folder instead when nothing else is in it. All of them share one folder. */
export const withEmptiedFolder = Effect.fn("linuxDesktopFiles.withEmptiedFolder")(function* (
  files: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (files.length === 0) return files;
  const folder = path.dirname(files[0]!);
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed(() => null));
  return names?.every((name) => files.includes(path.join(folder, name))) ? [folder] : files;
});
