export function isWindowsDrivePath(value: string): boolean {
  return /^[a-zA-Z]:([/\\]|$)/.test(value);
}

export function isUncPath(value: string): boolean {
  return value.startsWith("\\\\");
}

/**
 * Windows treats `/` and `\` alike, so any two leading separators name a UNC
 * or device path. Touching one makes Windows sign in to that host with the
 * user's NTLM credentials, so agent-authored paths must not reach one.
 */
export function isNetworkPath(value: string): boolean {
  return /^[\\/]{2}/.test(value);
}

/** A `\\wsl.localhost\<distro>` or `\\wsl$\<distro>` share: a WSL distro's files seen from Windows over 9P. */
export function isWslSharePath(value: string): boolean {
  return /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?wsl(?:\.localhost|\$)[\\/]/i.test(value.trim());
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value);
}

export function isExplicitRelativePath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  );
}

function isRootPath(value: string): boolean {
  // Bare C: means the current directory on C, not its root; require the drive separator.
  return value === "/" || value === "\\" || /^[a-zA-Z]:[/\\]$/.test(value);
}

function trimTrailingPathSeparators(value: string): string {
  if (value.length === 0 || isRootPath(value)) {
    return value;
  }
  const trimmed = value.startsWith("/")
    ? value.replace(/\/+$/g, "")
    : value.replace(/[\\/]+$/g, "");
  if (trimmed.length === 0) {
    return value;
  }
  return /^[a-zA-Z]:$/.test(trimmed) ? `${trimmed}\\` : trimmed;
}

export interface PathGuardResolver {
  readonly resolve: (value: string) => string;
  readonly join: (...paths: string[]) => string;
  readonly dirname: (value: string) => string;
  readonly sep: string;
}

const SHARED_CONTAINER_SEGMENTS: ReadonlyArray<ReadonlyArray<string>> = [
  ["Applications"],
  ["Library"],
  ["Library", "Application Support"],
  ["Library", "Caches"],
  ["Library", "Preferences"],
  ["Library", "Saved Application State"],
  ["Library", "Logs"],
  ["Library", "HTTPStorages"],
  ["Library", "WebKit"],
  ["Library", "LaunchAgents"],
  [".config"],
  [".cache"],
  [".local"],
  [".local", "share"],
  [".local", "share", "applications"],
  [".local", "share", "gnome-shell"],
  [".local", "share", "gnome-shell", "extensions"],
  ["AppData"],
  ["AppData", "Roaming"],
  ["AppData", "Local"],
  ["AppData", "Local", "Programs"],
];

function isWin32Guard(path: Pick<PathGuardResolver, "sep">, platform?: string): boolean {
  return platform === "win32" || (platform === undefined && path.sep === "\\");
}

export function normalizePathForGuard(
  path: Pick<PathGuardResolver, "resolve" | "sep">,
  value: string,
  platform?: string,
): string {
  const resolved = trimTrailingPathSeparators(path.resolve(trimTrailingPathSeparators(value)));
  return isWin32Guard(path, platform) ? resolved.toLowerCase() : resolved;
}

export function isSameOrWithinPath(input: {
  readonly path: Pick<PathGuardResolver, "resolve" | "sep">;
  readonly candidate: string;
  readonly directory: string;
  readonly platform?: string;
}): boolean {
  const win32 = isWin32Guard(input.path, input.platform);
  const candidate = normalizePathForGuard(input.path, input.candidate, input.platform);
  const directory = normalizePathForGuard(input.path, input.directory, input.platform);
  if (candidate === directory) return true;
  if (isRootPath(directory)) {
    return candidate.startsWith(directory);
  }
  return (
    candidate.startsWith(`${directory}${input.path.sep}`) ||
    (win32 && (candidate.startsWith(`${directory}/`) || candidate.startsWith(`${directory}\\`)))
  );
}

/** Whether a `--base-dir` / `T3CODE_HOME` target is safe to treat as this app's own home. */
export function isSafeAppHomeDirectory(input: {
  readonly path: PathGuardResolver;
  readonly candidate: string;
  readonly homeDirectory: string;
  readonly forbiddenHomeDirNames: ReadonlyArray<string>;
  readonly realPath?: string | undefined;
  readonly platform?: string | undefined;
}): boolean {
  const targets =
    input.realPath === undefined ? [input.candidate] : [input.candidate, input.realPath];
  const normalizedHome = normalizePathForGuard(input.path, input.homeDirectory, input.platform);
  return targets.every((target) => {
    if (target.trim().length === 0) return false;
    const resolved = trimTrailingPathSeparators(
      input.path.resolve(trimTrailingPathSeparators(target)),
    );
    if (resolved.length === 0 || resolved === input.path.dirname(resolved)) return false;
    if (normalizePathForGuard(input.path, resolved, input.platform) === normalizedHome) {
      return false;
    }
    return !input.forbiddenHomeDirNames.some((name) =>
      isSameOrWithinPath({
        path: input.path,
        candidate: resolved,
        directory: input.path.join(input.homeDirectory, name),
        ...(input.platform === undefined ? {} : { platform: input.platform }),
      }),
    );
  });
}

/** Guards against ever scheduling deletion of a root, home, shared OS container, or forbidden home. */
export function isSafeAppRemovalPath(input: {
  readonly path: PathGuardResolver;
  readonly candidate: string;
  readonly homeDirectory: string;
  readonly appDataDirectory: string;
  readonly forbiddenHomeDirNames: ReadonlyArray<string>;
  readonly platform?: string | undefined;
}): boolean {
  if (input.candidate.trim().length === 0) return false;
  const resolved = trimTrailingPathSeparators(
    input.path.resolve(trimTrailingPathSeparators(input.candidate)),
  );
  if (resolved.length === 0 || resolved === input.path.dirname(resolved)) return false;
  const normalized = normalizePathForGuard(input.path, resolved, input.platform);
  const home = input.path.resolve(trimTrailingPathSeparators(input.homeDirectory));
  const forbiddenExact = new Set([
    normalizePathForGuard(input.path, home, input.platform),
    normalizePathForGuard(input.path, input.appDataDirectory, input.platform),
    normalizePathForGuard(input.path, "/Applications", input.platform),
    ...SHARED_CONTAINER_SEGMENTS.map((segments) =>
      normalizePathForGuard(input.path, input.path.join(home, ...segments), input.platform),
    ),
  ]);
  if (forbiddenExact.has(normalized)) return false;
  return !input.forbiddenHomeDirNames.some((name) =>
    isSameOrWithinPath({
      path: input.path,
      candidate: resolved,
      directory: input.path.join(home, name),
      ...(input.platform === undefined ? {} : { platform: input.platform }),
    }),
  );
}

export function normalizeProjectPathForDispatch(value: string): string {
  const trimmed = value.trim();
  // A bare `C:` is drive-relative; adding a separator would turn it into the drive root.
  // The removal guards keep reading it as the root, which is the safer side for them.
  return /^[a-zA-Z]:$/.test(trimmed) ? trimmed : trimTrailingPathSeparators(trimmed);
}

export function normalizeProjectPathForComparison(value: string): string {
  const normalized = normalizeProjectPathForDispatch(value);
  if (isWindowsDrivePath(normalized) || isUncPath(normalized)) {
    return normalized.replaceAll("/", "\\").toLowerCase();
  }
  return normalized;
}

/** Whether `target` is `root` or a path inside it, under {@link normalizeProjectPathForComparison}. */
export function isSameOrInsideProjectPath(root: string, target: string): boolean {
  const rootKey = normalizeProjectPathForComparison(root);
  const targetKey = normalizeProjectPathForComparison(target);
  if (targetKey === rootKey) return true;
  const separator = isWindowsAbsolutePath(rootKey) ? "\\" : "/";
  return targetKey.startsWith(rootKey.endsWith(separator) ? rootKey : `${rootKey}${separator}`);
}

export function normalizeFileMetadataPath(value: string): string {
  const trimmed = value.trim();
  return isWindowsDrivePath(trimmed) || isUncPath(trimmed)
    ? normalizeProjectPathForComparison(trimmed)
    : trimTrailingPathSeparators(value);
}

// Windows refuses these as file names, with or without an extension.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

// Latin letters NFKD leaves whole (ł, ø, ß) or splits with a spacing mark (Ŀ, ŉ).
const LATIN_FOLDS: Record<string, string> = {
  Ŀ: "L",
  ŀ: "l",
  ŉ: "n",
  Đ: "D",
  đ: "d",
  Ð: "D",
  ð: "d",
  ß: "ss",
  ẞ: "SS",
  Ł: "L",
  ł: "l",
  Ø: "O",
  ø: "o",
  Æ: "AE",
  æ: "ae",
  Œ: "OE",
  œ: "oe",
  Þ: "TH",
  þ: "th",
  Ħ: "H",
  ħ: "h",
  ı: "i",
  ĸ: "q",
  Ŋ: "N",
  ŋ: "n",
  Ŧ: "T",
  ŧ: "t",
};
const LATIN_FOLD_PATTERN = new RegExp(`[${Object.keys(LATIN_FOLDS).join("")}]`, "g");

/** Folds accented Latin letters to ASCII ("tìm" -> "tim"); other scripts pass through. */
export function foldLatinDiacritics(text: string): string {
  if (!/[^\x00-\x7f]/.test(text)) return text;
  return text
    .replace(LATIN_FOLD_PATTERN, (letter) => LATIN_FOLDS[letter] ?? letter)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

/** Lowercases and folds accented Latin letters, leaving marks on other scripts intact. */
export function foldLatinLowercase(text: string): string {
  if (!/[^\x00-\x7f]/.test(text)) return text.toLowerCase();
  return text
    .toLowerCase()
    .normalize("NFC")
    .replace(/\p{Script=Latin}\p{M}*/gu, (letter) => foldLatinDiacritics(letter));
}

/** `foldLatinLowercase` for matching: a query ending in Σ lowercases to final ς, names keep σ. */
export function foldSearchText(text: string): string {
  return foldLatinLowercase(text).replace(/ς/g, "σ");
}

export function newProjectFolderName(name: string): string {
  const slug = foldLatinDiacritics(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  if (slug.length === 0) return "project";
  return WINDOWS_RESERVED_NAME.test(slug) ? `${slug}-project` : slug;
}

const SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN = /^\/[A-Za-z]:[\\/]/;

/** Browser URL parsers write `C:/foo` as `/C:/foo` for file URLs. */
export function stripSlashPrefixedWindowsDrive(path: string): string {
  return SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN.test(path) ? path.slice(1) : path;
}

export function isPosixAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") && !isNetworkPath(path) && !SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN.test(path)
  );
}

export function fileBasename(path: string): string {
  const isPosix = isPosixAbsolutePath(path);
  const trimmed = path.replace(isPosix ? /\/+$/ : /[/\\]+$/, "");
  if (trimmed.length === 0) return path;
  const separatorIndex = isPosix
    ? trimmed.lastIndexOf("/")
    : Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separatorIndex >= 0 ? trimmed.slice(separatorIndex + 1) : trimmed;
}

/** A path's last segment composed to NFC for display: macOS stores many names in NFD. */
export function fileDisplayName(path: string): string {
  return fileBasename(path).normalize("NFC");
}

export function workspaceRelativeFilePath(
  path: string,
  workspaceRoot: string | null | undefined,
): string | null {
  if (!workspaceRoot) return null;
  const caseInsensitive =
    isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(workspaceRoot)) ||
    (isNetworkPath(workspaceRoot) && isUncPath(path));
  const normalizedPath = caseInsensitive
    ? stripSlashPrefixedWindowsDrive(path.replaceAll("\\", "/"))
    : path;
  const normalizedRoot = (
    caseInsensitive
      ? stripSlashPrefixedWindowsDrive(workspaceRoot.replaceAll("\\", "/"))
      : workspaceRoot
  ).replace(/\/+$/, "");
  const pathForCompare = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
  const rootForCompare = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (pathForCompare.replace(/\/+$/, "") === rootForCompare) return ".";
  if (!pathForCompare.startsWith(`${rootForCompare}/`)) return null;
  const relativePath = normalizedPath.slice(normalizedRoot.length + 1).replace(/^\/+/, "");
  // `/repo/../x` starts with the root but escapes it; the server rejects that as a workspace path.
  let depth = 0;
  for (const segment of relativePath.split("/")) {
    if (segment === "..") depth -= 1;
    else if (segment.length > 0 && segment !== ".") depth += 1;
    if (depth < 0) return null;
  }
  return relativePath;
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

/** Both ~/ and ~\ home prefixes are expanded by the destination server. */
export function isHostPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/") || value.startsWith("~\\");
}

// Finder and Explorer copy a path ready for a shell: `'/a b'`, `/a\'s\ b`, or `"C:\a b"`.
// Explorer's `"C:\"` ends in a backslash, so Windows paths are matched before shell escapes are.
const QUOTED_PATH_AT_END =
  /(?:'((?:[^']|'\\'')+)'|"([a-zA-Z]:[^"]*|\\\\[^"]*)"|"((?:[^"\\]|\\[\s\S])+)")\s*$/;
const SHELL_ESCAPE = /\\([\s'"\\()[\]{}<>|&;$`!*?#~^=,])/g;
// Inside POSIX double quotes a backslash only escapes these; `"\q"` keeps its backslash.
const DOUBLE_QUOTED_ESCAPE = /\\(["\\$`])/g;

// Folder browsers only navigate `~/` home paths, so a pasted `~\` path is not a replacement.
function isPastedFolderPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/");
}

/**
 * What a folder box holds after a change. A full path pasted into it replaces the box, even after
 * the text already there, because `~/'/a b'` would create that nested folder.
 */
export function resolvePastedPath(previous: string, next: string): string {
  const isTyping = next.startsWith(previous)
    ? next.length === previous.length + 1
    : previous.startsWith(next);
  if (isTyping) return next;

  const match = QUOTED_PATH_AT_END.exec(next);
  // Text before the quote that wasn't in the box is a search, not a folder to paste after.
  if (match && previous.startsWith(next.slice(0, match.index).trimEnd())) {
    const quoted =
      match[1]?.replaceAll("'\\''", "'") ??
      match[2] ??
      match[3]?.replace(DOUBLE_QUOTED_ESCAPE, "$1") ??
      "";
    if (isPastedFolderPath(quoted)) return quoted;
  }

  // Without a trailing separator, `/a` then `/a/b` is a longer path, not one pasted after a folder.
  const afterFolder = /[/\\]$/.test(previous) && next.startsWith(previous);
  const path = afterFolder ? next.slice(previous.length) : next;
  if (!isPastedFolderPath(path)) return next;
  // `\` separates folders in Windows paths, so it only escapes in `/` and `~/` paths.
  if (isWindowsAbsolutePath(path)) return path;
  // A //host/share (or /\host/share, as Windows reads either separator) is ambiguous without the
  // destination platform, so keep its `\,` rather than strip a possible Windows separator.
  // Host names cannot contain a comma, which keeps the POSIX `/\,dir` escape decoding.
  const hasNetworkShare = /^\/[/\\][^/\\,]+[/\\]+[^/\\]+(?:[/\\]|$)/.test(path);
  return path.replace(SHELL_ESCAPE, (match, char: string) =>
    char === "," && hasNetworkShare ? match : char,
  );
}

export function resolveWorkspaceFilePath(path: string, workspaceRoot: string): string {
  if (isAbsolutePath(path) || path.startsWith("~/") || path.startsWith("~\\")) return path;
  const isWindows = isWindowsAbsolutePath(workspaceRoot);
  const base = workspaceRoot.replace(isWindows ? /[/\\]+$/ : /\/+$/, "");
  return isWindows ? `${base}\\${path.replaceAll("/", "\\")}` : `${base}/${path}`;
}
