// Registers `inlineMath` in mdast for packages that never import remark-math themselves.
/// <reference types="remark-math" />
import type { ElementContent } from "hast";
import type { PhrasingContent } from "mdast";
import { decodeString } from "micromark-util-decode-string";
import type { mediaKindFromPath } from "./mediaPreview.ts";
import {
  isHostPath,
  isNetworkPath,
  isWindowsAbsolutePath,
  isWindowsDrivePath,
  stripSlashPrefixedWindowsDrive,
  workspaceRelativeFilePath,
} from "./path.ts";
import { visitMarkdownLines } from "./markdownLines.ts";
import {
  type FilePathPosition,
  formatFilePathPosition,
  parseFileUrlHref,
  resolveMarkdownLinkPath,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "./fileLinks.ts";

const RELATIVE_PATH_PREFIX_PATTERN = /^(~\/|\.{1,2}\/)/;

// A bare root has no folder or file name to show or open.
const ROOT_ONLY_PATH_PATTERN = /^(?:~\/|\.{1,2}\/|\/|[A-Za-z]:[\\/]|\\\\)$/;

// Names may use any script (`線性代數/考試.pdf`), routing punctuation (`posts.$id.tsx`,
// `(group)/[id]/+page.svelte`, `@scope/pkg`) and `&',!` (`docs/R&D/notes.md`). A `#`, `%` or `?`
// here was percent-encoded in the link. The final segment is optional so an explicit
// folder link may end in `/` (`patches/`, `docs/My Folder/`). A bare name with no slash still fails.
const RELATIVE_FILE_PATH_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+)*\/)+(?:[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+@()[\]&',!#%?-]+)*(?::\d+(?::\d+|[-\u2013]\d+)?)?)?$/u;

// A bare dotfile (`.gitignore`, `.npmrc`) has no name before its only dot.
const DOTFILE_NAME_PATTERN = /^\.[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*$/u;

// No `@` here: `me@example.com` is an address, not a file.
const RELATIVE_FILE_NAME_PATTERN =
  /^[\p{L}\p{M}\p{N}._$+()[\]&',!#%?-]+(?: +[\p{L}\p{M}\p{N}._$+()[\]&',!#%?-]+)*\.[\p{L}\p{M}\p{N}_-]+(?::\d+(?::\d+|[-\u2013]\d+)?)?$/u;

const EXTERNAL_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;

const POSITION_SUFFIX_PATTERN = /:\d+(?::\d+|[-\u2013]\d+)?$/;

const HASH_POSITION_PATTERN = /#L\d+(?:C\d+)?(?:[-\u2013]L?\d+(?:C\d+)?)?$/i;

const INLINE_CODE_POSITION_PATTERN =
  /(?::\d+(?::\d+|[-\u2013]\d+)?|#L\d+(?:C\d+)?(?:[-\u2013]L?\d+(?:C\d+)?)?)$/i;

const POSITION_ONLY_PATTERN = /^\d+(?::\d+|[-\u2013]\d+)?$/;

const INLINE_CODE_WHITESPACE_PATTERN = /\s/;

// Inline code with spaces is a file only when it is absolute and every word is a plain name:
// `/Users/me/Mobile Documents/a - b.md` is, `/usr/bin/python3 -m venv .venv` (a flag) is not.
// A space only in the last segment reads as a command (`/usr/local/bin/node server.js`), so it
// must sit under a user root, and nothing after a bin folder counts.
const SPACED_ABSOLUTE_PATH_ROOT_PATTERN = /^(?:\/|~\/|[A-Za-z]:[\\/]|\\\\)/;
const SPACED_PATH_BODY_PATTERN =
  /^(?:[\p{L}\p{M}\p{N}._$+@()[\]-]+(?: +(?!-+\p{L})[\p{L}\p{M}\p{N}._$+@()[\]-]+)*(?:[\\/]|$))+$/u;

function isSpacedAbsoluteFilePath(text: string): boolean {
  const root = SPACED_ABSOLUTE_PATH_ROOT_PATTERN.exec(text)?.[0];
  if (root === undefined) return false;
  const body = text.slice(root.length).replace(INLINE_CODE_POSITION_PATTERN, "");
  if (!SPACED_PATH_BODY_PATTERN.test(body)) return false;
  const firstSpace = body.indexOf(" ");
  const foldersBeforeSpace = body.slice(0, firstSpace).split(PATH_SEPARATOR_PATTERN).slice(0, -1);
  if (foldersBeforeSpace.some((folder) => folder === "bin" || folder === "sbin")) return false;
  const spaceInFolder = PATH_SEPARATOR_PATTERN.test(body.slice(firstSpace));
  if (root === "\\\\" && foldersBeforeSpace.length < (spaceInFolder ? 1 : 2)) return false;
  if (!spaceInFolder && root === "/" && !/^(?:Users|home)[\\/]/.test(body)) return false;
  if (PATH_SEPARATOR_PATTERN.test(body.at(-1) ?? "")) return true;
  const basename = body.split(PATH_SEPARATOR_PATTERN).at(-1) ?? "";
  return hasExtensionOrIsDotfile(basename) || EXTENSIONLESS_FILE_NAMES.has(basename);
}

const PATH_SEPARATOR_PATTERN = /[\\/]/;
// Agents shorten long paths with a `...` or `…` segment, which no file chip can open.
const ELIDED_PATH_SEGMENT_PATTERN = /(?:^|[\\/])(?:\.{3,}|…)(?:[\\/]|$)/;

const FILE_EXTENSION_PATTERN = /\.[A-Za-z0-9_-]+$/;
function hasExtensionOrIsDotfile(basename: string): boolean {
  return FILE_EXTENSION_PATTERN.test(basename) || DOTFILE_NAME_PATTERN.test(basename);
}
const ANY_FILE_EXTENSION_PATTERN = /\.[^./\\]+$/;
const VERSION_SUFFIX_PATTERN = /\d\.\d[^.]*$/;
const NUMERIC_DOTTED_PATTERN = /^\d+(?:\.\d+)+$/;

const POSIX_FILE_ROOT_PREFIXES = [
  "/Users/",
  "/home/",
  "/tmp/",
  "/var/",
  "/etc/",
  "/opt/",
  "/mnt/",
  "/Volumes/",
  "/private/",
  "/root/",
  "/usr/",
  "/bin/",
  "/sbin/",
  "/lib/",
  "/lib64/",
  "/srv/",
  "/dev/",
  "/proc/",
  "/sys/",
  "/run/",
  "/boot/",
  "/media/",
  "/workspace/",
  "/workspaces/",
] as const;

export const EXTENSIONLESS_FILE_NAMES: ReadonlySet<string> = new Set([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "Dockerfile",
  "Containerfile",
  "Justfile",
  "justfile",
  "Rakefile",
  "Gemfile",
  "Procfile",
  "Brewfile",
  "Caddyfile",
  "Vagrantfile",
  "Jenkinsfile",
  "Podfile",
  "Fastfile",
  "Appfile",
  "Pipfile",
  "Tiltfile",
  "Earthfile",
  "Snakefile",
  "Dangerfile",
  "Guardfile",
  "Capfile",
  "Cartfile",
  "Berksfile",
  "BUILD",
  "WORKSPACE",
  "LICENSE",
  "LICENCE",
  "COPYING",
  "NOTICE",
  "AUTHORS",
  "CONTRIBUTORS",
  "CHANGELOG",
  "README",
  "CODEOWNERS",
]);

const SINGLE_LABEL_HOSTNAMES = new Set(["localhost"]);

const GENERIC_HOSTNAME_TLDS = new Set([
  "com",
  "net",
  "org",
  "io",
  "dev",
  "app",
  "ai",
  "co",
  "edu",
  "gov",
  "mil",
  "info",
  "biz",
  "xyz",
  "me",
  "tv",
  "gg",
  "chat",
  "cloud",
  "site",
  "online",
  "tech",
  "store",
  "link",
]);

const COUNTRY_HOSTNAME_TLDS = new Set([
  "uk",
  "de",
  "fr",
  "nl",
  "se",
  "no",
  "fi",
  "dk",
  "pl",
  "ch",
  "at",
  "be",
  "es",
  "it",
  "pt",
  "eu",
  "us",
  "ca",
  "au",
  "nz",
  "jp",
  "kr",
  "cn",
  "br",
  "ru",
  "mx",
  "ie",
  "cz",
  "tr",
  "sg",
  "hk",
  // C++ sources end in `.cc`, so `allocator.cc:217` names a file, not a host and port.
  "cc",
]);

function looksLikeHostname(segment: string, hasPosition: boolean): boolean {
  if (segment.startsWith(".")) return false;
  const lowered = segment.toLowerCase();
  if (SINGLE_LABEL_HOSTNAMES.has(lowered)) return true;
  if (NUMERIC_DOTTED_PATTERN.test(segment)) return true;
  const labels = lowered.split(".");
  const lastLabel = labels.at(-1);
  if (labels.length < 2 || lastLabel === undefined) return false;
  if (GENERIC_HOSTNAME_TLDS.has(lastLabel)) return true;
  return !hasPosition && COUNTRY_HOSTNAME_TLDS.has(lastLabel);
}

export function inlineCodeFilePathCandidate(codeText: string): string | null {
  const trimmed = codeText.trim();
  if (trimmed.length === 0 || trimmed.includes("`") || /[<>]/.test(trimmed)) return null;
  if (INLINE_CODE_WHITESPACE_PATTERN.test(trimmed) && !isSpacedAbsoluteFilePath(trimmed)) {
    return null;
  }

  const candidate = isWindowsAbsolutePath(trimmed) ? trimmed : trimmed.replaceAll("\\", "/");
  const position = INLINE_CODE_POSITION_PATTERN.exec(candidate)?.[0];
  const hasPosition = position !== undefined;
  const withoutPosition = candidate.replace(INLINE_CODE_POSITION_PATTERN, "");
  // Resolvers cut a path at its first `#` or `?`, so a name holding one would open a cut-off file.
  // A `*` makes it a glob, not one file.
  if (/[#?*]/.test(withoutPosition)) return null;
  if (!hasPosition && !PATH_SEPARATOR_PATTERN.test(candidate)) return null;
  if (ELIDED_PATH_SEGMENT_PATTERN.test(withoutPosition)) return null;
  if (ROOT_ONLY_PATH_PATTERN.test(withoutPosition)) return null;

  const hasExplicitPathShape =
    RELATIVE_PATH_PREFIX_PATTERN.test(candidate) ||
    candidate.startsWith("/") ||
    isWindowsAbsolutePath(candidate);
  if (!hasExplicitPathShape) {
    // Markdown destinations accept `patches/`. Inline code still needs a
    // file-shaped final segment, so a trailing slash stays plain code.
    if (withoutPosition.endsWith("/")) return null;
    // Link destinations allow these in a name; in code they are `!dist/a.js`, `a.ts,b.ts`,
    // `make&&./run.sh`. Tested decoded, so `docs/My%20File.md` is still a file.
    const decodedPath = safeDecodeURIComponent(
      splitMarkdownLinkSearchAndHash(withoutPosition).path,
    );
    if (/[&',!#%?]/.test(decodedPath)) return null;
    const firstSegment = withoutPosition.split("/")[0] ?? withoutPosition;
    if (looksLikeHostname(firstSegment, hasPosition)) return null;
    const basename =
      withoutPosition
        .replace(/[/\\]+$/, "")
        .split(/[\\/]/)
        .at(-1) ?? "";
    if (VERSION_SUFFIX_PATTERN.test(basename)) return null;
    if (!hasExtensionOrIsDotfile(basename)) {
      if (!hasPosition) return EXTENSIONLESS_FILE_NAMES.has(basename) ? candidate : null;
      // A `:line` suffix alone does not make `I/W217:220` a file reference.
      if (
        withoutPosition.includes("/") &&
        !ANY_FILE_EXTENSION_PATTERN.test(basename) &&
        !EXTENSIONLESS_FILE_NAMES.has(basename)
      ) {
        return null;
      }
    }
  }
  return candidate;
}

export function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Markdown whitespace is ASCII, so a path may end in U+00A0. A `$` regex would be quadratic.
function trimAscii(value: string): string {
  let end = value.length;
  while (/[ \t\r\n]/.test(value[end - 1] ?? "")) end--;
  return value.slice(0, end).replace(/^[ \t\r\n]+/, "");
}

// An angle destination may start or end in whitespace, which later trimming would drop, so encode it
// as the renderer does once decoded. Words encodes what `encodeURI` does except `%`; micromark also
// escapes a `%` that two alphanumerics do not follow.
export function encodeMarkdownLinkBoundaryWhitespace(url: string, strayPercent: boolean): string {
  if (!/^[ \t]|[ \t]$/.test(url)) return url;
  const escaped = strayPercent ? url.replace(/%(?![\dA-Za-z]{2})/g, "%25") : url;
  const wellFormed = escaped.replace(/\p{Cs}/gu, "\uFFFD");
  return wellFormed
    .split("%")
    .map((part) => encodeURI(part))
    .join("%");
}

export function normalizeMarkdownLinkDestination(value: string): string {
  const trimmed = trimAscii(value);
  return trimmed.startsWith("<") && trimmed.endsWith(">") ? trimmed.slice(1, -1) : trimmed;
}

export function splitMarkdownLinkSearchAndHash(value: string): {
  readonly path: string;
  readonly hash: string;
} {
  const hashIndex = value.indexOf("#");
  const pathWithSearch = hashIndex >= 0 ? value.slice(0, hashIndex) : value;
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : "";
  const queryIndex = pathWithSearch.indexOf("?");
  return {
    path: queryIndex >= 0 ? pathWithSearch.slice(0, queryIndex) : pathWithSearch,
    hash,
  };
}

/**
 * The decoded path a markdown destination names on the host, before any workspace resolution, or
 * null for a `file:` URL that does not parse. Clients and the guest media route both read it here.
 */
export function markdownDestinationHostPath(source: string): string | null {
  if (/^file:/i.test(source)) {
    const target = parseFileUrlHref(source);
    return target === null
      ? null
      : stripSlashPrefixedWindowsDrive(safeDecodeURIComponent(target.path));
  }
  return stripSlashPrefixedWindowsDrive(
    safeDecodeURIComponent(splitMarkdownLinkSearchAndHash(source).path),
  );
}

/**
 * The key a message's media sizes use for an image `src`. Clients read the percent-encoded `src`
 * the chat pipeline renders, and mobile parsers may not encode it, so both key by the decoded host path.
 */
export function markdownImageSizeKey(destination: string): string {
  const normalized = normalizeMarkdownLinkDestination(destination);
  return markdownDestinationHostPath(normalized) ?? normalized;
}

const DIRECT_IMAGE_SOURCE_PATTERN = /^(?:https?:|data:|blob:|\/\/)/i;
const URI_SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;

export type MarkdownImageSource =
  | { readonly _tag: "Direct"; readonly uri: string }
  | { readonly _tag: "WorkspaceFile"; readonly path: string; readonly relative?: true }
  | { readonly _tag: "Blocked" };

// A POSIX filename may contain a backslash, so only Windows roots treat it as a separator.
function joinWorkspacePath(workspaceRoot: string, relativePath: string): string {
  if (!isWindowsAbsolutePath(workspaceRoot)) {
    return `${workspaceRoot.replace(/\/+$/, "")}/${relativePath.replace(/^\/+/, "")}`;
  }
  const root = workspaceRoot.replace(/[\\/]+$/, "");
  return `${root}\\${relativePath.replace(/[\\/]/g, "\\").replace(/^\\+/, "")}`;
}

/** Rendering is not a click, so a network path loads only from the project's own share. */
function hostFileSource(
  path: string,
  workspaceRoot: string | null | undefined,
): MarkdownImageSource {
  return isNetworkPath(path) && workspaceRelativeFilePath(path, workspaceRoot) === null
    ? { _tag: "Blocked" }
    : { _tag: "WorkspaceFile", path };
}

/**
 * Filesystem paths belong to the environment host and must never reach a
 * browser or native image component without first becoming a signed asset URL.
 */
export function classifyMarkdownImageSource(
  value: string | null | undefined,
  workspaceRoot?: string | null,
): MarkdownImageSource {
  if (value === null || value === undefined) return { _tag: "Blocked" };

  const source = normalizeMarkdownLinkDestination(value);
  if (source.length === 0 || source.startsWith("#") || source.startsWith("?")) {
    return { _tag: "Blocked" };
  }
  if (DIRECT_IMAGE_SOURCE_PATTERN.test(source)) {
    return { _tag: "Direct", uri: source };
  }

  const path = markdownDestinationHostPath(source);
  if (path === null) return { _tag: "Blocked" };
  if (/^file:/i.test(source)) return hostFileSource(path, workspaceRoot);
  if (path.length === 0) return { _tag: "Blocked" };
  if (path.startsWith("/") || isWindowsAbsolutePath(path)) {
    return hostFileSource(path, workspaceRoot);
  }
  if (URI_SCHEME_PATTERN.test(path) || path.startsWith("~/") || path.startsWith("~\\")) {
    return { _tag: "Blocked" };
  }
  if (!workspaceRoot) return { _tag: "Blocked" };

  return { _tag: "WorkspaceFile", path: joinWorkspacePath(workspaceRoot, path), relative: true };
}

/**
 * A tool reports the literal path it read, not a markdown destination. Escape what markdown
 * resolution would decode or split off, so a name like Grok's `sessions/%2FUsers...` survives.
 */
export function viewedImageMarkdownSource(path: string): string {
  return /^file:/i.test(path) ? path : path.replace(/[%#?]/g, encodeURIComponent);
}

export function shouldRenderMarkdownImageAsFileLink(
  source: MarkdownImageSource,
  mediaKind: ReturnType<typeof mediaKindFromPath>,
): boolean {
  return source._tag === "WorkspaceFile" && mediaKind === null;
}

export function isMarkdownFileLinkLabel(label: string, href: string): boolean {
  const destination = parseMarkdownFileLink(href);
  if (!destination) return false;
  const normalize = (path: string) =>
    path.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const trimmed = label.trim();
  const isWindowsDestination = isWindowsAbsolutePath(destination.path);
  const destinationPath = isWindowsDestination
    ? normalize(destination.path).toLowerCase()
    : normalize(destination.path);
  const matchesLabelPosition = (labelPosition: FilePathPosition): boolean => {
    if (
      (labelPosition.line !== undefined && labelPosition.line !== destination.line) ||
      (labelPosition.column !== undefined && labelPosition.column !== destination.column) ||
      (labelPosition.endLine !== undefined && labelPosition.endLine !== destination.endLine)
    ) {
      return false;
    }
    let labelPath = normalize(labelPosition.path);
    if (labelPath.length === 0) return true;
    if (isWindowsDestination) {
      labelPath = labelPath.toLowerCase();
    }
    return destinationPath === labelPath || destinationPath.endsWith(`/${labelPath}`);
  };
  const hashIndex = trimmed.lastIndexOf("#");
  if (hashIndex >= 0) {
    const path = trimmed.slice(0, hashIndex);
    const anchored = splitFilePathPosition(path, trimmed.slice(hashIndex));
    // A `:line` suffix before the hash wins in splitFilePathPosition; only a position from the anchor counts here.
    if (anchored.line !== undefined && anchored.path === path && matchesLabelPosition(anchored)) {
      return true;
    }
  }
  return (
    matchesLabelPosition(splitFilePathPosition(trimmed)) ||
    (trimmed.length > 0 && matchesLabelPosition(splitFilePathPosition(label)))
  );
}

/** Only a label that names its file takes precedence over math inside it, as in `$org-$repo.ts`. */
export function literalFileLinkLabel(
  source: string,
  href: string,
  children: ReadonlyArray<PhrasingContent | ElementContent>,
): string | null {
  if (!href.includes("$") && !href.includes("%24")) return null;
  let label = "";
  let hasMath = false;
  for (const child of children) {
    if (child.type === "text") {
      label += child.value;
      continue;
    }
    if (child.type !== "inlineMath" && !(child.type === "element" && child.tagName === "svg")) {
      return null;
    }
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    if (start === undefined || end === undefined || source[start] !== "$") return null;
    label += decodeString(source.slice(start, end));
    hasMath = true;
  }
  return hasMath && isMarkdownFileLinkLabel(label, href) ? label : null;
}

export function isRelativeFilePath(path: string): boolean {
  return (
    RELATIVE_PATH_PREFIX_PATTERN.test(path) ||
    (!path.startsWith("/") && !isWindowsAbsolutePath(path))
  );
}

function looksLikePosixFilesystemPath(path: string, hasLinePosition: boolean): boolean {
  if (!path.startsWith("/")) return false;
  if (POSIX_FILE_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  if (POSITION_SUFFIX_PATTERN.test(path)) return true;
  const basename = path.slice(path.lastIndexOf("/") + 1);
  if (hasLinePosition && basename.length > 0) return true;
  return EXTENSIONLESS_FILE_NAMES.has(basename) || hasExtensionOrIsDotfile(basename.trimEnd());
}

function looksLikeFilePath(path: string, authoredPath: string, hasLinePosition: boolean): boolean {
  if (isWindowsAbsolutePath(path) || RELATIVE_PATH_PREFIX_PATTERN.test(path)) return true;
  if (path.startsWith("/")) return looksLikePosixFilesystemPath(authoredPath, hasLinePosition);
  if (EXTENSIONLESS_FILE_NAMES.has(path) || DOTFILE_NAME_PATTERN.test(path)) return true;
  return RELATIVE_FILE_PATH_PATTERN.test(authoredPath) || RELATIVE_FILE_NAME_PATTERN.test(path);
}

function hasExternalScheme(path: string): boolean {
  if (isWindowsAbsolutePath(path)) return false;
  const match = path.match(EXTERNAL_SCHEME_PATTERN);
  if (!match) return false;
  const rest = match[2] ?? "";
  if (rest.startsWith("//")) return true;
  return !POSITION_ONLY_PATTERN.test(rest);
}

export function parseMarkdownSandboxFileLink(href: string): FilePathPosition | null {
  const prefix = /^sandbox:/i.exec(href);
  if (!prefix) return null;

  const source = splitMarkdownLinkSearchAndHash(href.slice(prefix[0].length));
  const path = safeDecodeURIComponent(source.path);
  // A sandbox URI names a local file on the thread host, never a network share.
  if (
    !/^(?:\/|[A-Za-z]:[\\/])/.test(path) ||
    path.length < 2 ||
    isNetworkPath(path) ||
    path.includes("\0") ||
    /[\t\r\n]/.test(path)
  ) {
    return null;
  }
  const position = splitFilePathPosition(
    stripSlashPrefixedWindowsDrive(path),
    safeDecodeURIComponent(source.hash),
  );
  return ELIDED_PATH_SEGMENT_PATTERN.test(position.path) ? null : position;
}

// Models sometimes emit a zero-width character before an absolute path. Only a single `/` or a
// drive root may follow, so `//host` shares and every other destination keep their spelling.
const STRAY_INVISIBLE_ABSOLUTE_PATH_PREFIX =
  /^[\u200B-\u200D\u2060\uFEFF]+(?=\/(?![\\/])|[A-Za-z]:[\\/])/;

export function parseMarkdownFileLink(href: string): FilePathPosition | null {
  const normalized = normalizeMarkdownLinkDestination(href);
  if (normalized.length === 0 || normalized.startsWith("#") || normalized.startsWith("//")) {
    return null;
  }

  const sandboxFile = parseMarkdownSandboxFileLink(normalized);
  if (sandboxFile) return sandboxFile;

  const fileUrl = normalized.toLowerCase().startsWith("file:")
    ? parseFileUrlHref(normalized)
    : null;
  const source = fileUrl ?? splitMarkdownLinkSearchAndHash(normalized);
  const path = stripSlashPrefixedWindowsDrive(
    safeDecodeURIComponent(trimAscii(source.path)).replace(
      STRAY_INVISIBLE_ABSOLUTE_PATH_PREFIX,
      "",
    ),
  );
  const hash = safeDecodeURIComponent(trimAscii(source.hash));
  if (path.length === 0 || path.includes("\0") || hasExternalScheme(path)) return null;
  if (fileUrl !== null && /^\/+$/.test(path)) return null;

  const position = parseFilePathLink(path, hash, fileUrl !== null);
  // `src\a.ts` is Windows-relative. A link that already parses keeps its spelling, since POSIX
  // names may contain `\`; a rooted `\\host` or `\foo` would change root if rewritten.
  if (position || /^[\\/]/.test(path) || isWindowsAbsolutePath(path)) return position;
  return path.includes("\\") ? parseFilePathLink(path.replaceAll("\\", "/"), hash) : null;
}

function parseFilePathLink(path: string, hash: string, isFileUrl = false): FilePathPosition | null {
  const position = splitFilePathPosition(path, hash);
  return !ELIDED_PATH_SEGMENT_PATTERN.test(position.path) &&
    (isFileUrl || looksLikeFilePath(position.path, path, position.line !== undefined))
    ? position
    : null;
}

const BACKTICK_RUN_PATTERN = /`+/g;

/** `open` and `close` are where the span's two backtick runs start. */
function visitLineCodeSpans(
  line: string,
  visit: (open: number, close: number, ticks: number) => void,
) {
  const runs = line.includes("`") ? [...line.matchAll(BACKTICK_RUN_PATTERN)] : [];
  if (runs.length < 2) return;
  const runsByLength = new Map<number, number[]>();
  for (const [i, run] of runs.entries()) {
    const indexes = runsByLength.get(run[0].length);
    if (indexes) indexes.push(i);
    else runsByLength.set(run[0].length, [i]);
  }
  const cursorByLength = new Map<number, number>();
  let textStart = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i]!;
    let backslashes = 0;
    while (run.index - backslashes > textStart && line[run.index - backslashes - 1] === "\\") {
      backslashes += 1;
    }
    // An escaped backtick is literal outside code spans; only closers keep backslashes literal.
    const length = run[0].length - (backslashes % 2);
    const candidates = runsByLength.get(length) ?? [];
    let cursor = cursorByLength.get(length) ?? 0;
    while (cursor < candidates.length && candidates[cursor]! <= i) cursor += 1;
    cursorByLength.set(length, cursor);
    const close = candidates[cursor];
    if (length === 0 || close === undefined) continue;
    visit(run.index, runs[close]!.index, run[0].length);
    i = close;
    textStart = runs[close]!.index + runs[close]![0].length;
  }
}

const TABLE_DELIMITER_PATTERN = /^\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

function tableColumnCount(row: string): number {
  const trimmed = row.trimEnd();
  let columns = 1;
  for (const match of trimmed.matchAll(/\\[\\|]|\|/g)) {
    if (match[0] === "|" && match.index > 0 && match.index < trimmed.length - 1) columns += 1;
  }
  return columns;
}

export function isTableDelimiter(header: string, line: string): boolean {
  const first = line[0];
  if (first !== "|" && first !== ":" && first !== "-" && first !== " ") return false;
  return (
    header.trimEnd() !== "|" &&
    (line.includes("|") || line.includes(":")) &&
    TABLE_DELIMITER_PATTERN.test(line) &&
    tableColumnCount(line) === tableColumnCount(header)
  );
}

// Normalize lone CR without changing offsets or splitting CRLF into two line endings.
function normalizeLoneCarriageReturns(text: string): string {
  return text.includes("\r") ? text.replace(/\r(?!\n)/g, "\n") : text;
}

export function extractInlineCodeSpans(text: string): string[] {
  if (!text.includes("`")) return [];
  const markdown = normalizeLoneCarriageReturns(text);
  // Code in a link or image label never becomes a file chip, so mask the whole link.
  // An enclosing image is visited after the links in its label and replaces their ranges.
  const links: Array<[number, number]> = [];
  if (markdown.includes("](")) {
    visitLinkTails(markdown, (_href, _from, end, start) => {
      while ((links.at(-1)?.[0] ?? -1) >= start) links.pop();
      links.push([start, end]);
    });
  }
  let masked = "";
  let copied = 0;
  for (const [start, end] of links) {
    masked += markdown.slice(copied, start) + markdown.slice(start, end).replaceAll("`", " ");
    copied = end;
  }
  const spans: string[] = [];
  const inlineMarkdown = copied > 0 ? masked + markdown.slice(copied) : undefined;
  visitMarkdownLines(markdown, (line, start, code) => {
    if (code) return;
    const source = inlineMarkdown?.slice(start, start + line.length) ?? line;
    visitLineCodeSpans(source, (open, close, ticks) => {
      const span = source.slice(open + ticks, close).trim();
      if (span) spans.push(span);
    });
  });
  return spans;
}

/** Fenced and indented code lines, and inline code that closes on its own line, in text order. */
export function markdownCodeRanges(text: string) {
  const ranges: Array<{ start: number; end: number }> = [];
  if (!/`|~~~| {4}|\t/.test(text)) return ranges;
  visitMarkdownLines(normalizeLoneCarriageReturns(text), (line, start, code) => {
    if (code) {
      ranges.push({ start, end: start + line.length });
      return;
    }
    visitLineCodeSpans(line, (open, close, ticks) => {
      ranges.push({ start: start + open, end: start + close + ticks });
    });
  });
  return ranges;
}

function markdownRunEndFinder(markdown: string, delimiter: RegExp) {
  let runStart = -1;
  let runEnd = -1;
  return (start: number) => {
    if (start >= runStart && start <= runEnd) return runEnd;
    delimiter.lastIndex = start;
    runStart = start;
    let match = delimiter.exec(markdown);
    while (match?.[0].length === 2 && match[0][0] === "\\") match = delimiter.exec(markdown);
    runEnd = match?.index ?? markdown.length;
    return runEnd;
  };
}

function markdownLinkTailScanner(markdown: string) {
  // A blank line ends the paragraph, so no part of a link's tail runs past one.
  const whitespaceEnd = markdownRunEndFinder(markdown, /[^ \t\r\n\f\v]|\n[ \t\r]*\n/g);
  // Escape pairs (`\"`, `\\`) match so the finder can skip them.
  const doubleQuoteEnd = markdownRunEndFinder(markdown, /\\[\\"]|"|\n[ \t\r]*\n/g);
  const singleQuoteEnd = markdownRunEndFinder(markdown, /\\[\\']|'|\n[ \t\r]*\n/g);
  const parenthesisEnd = markdownRunEndFinder(markdown, /\\[\\()]|[()]|\n[ \t\r]*\n/g);
  const titleWhitespaceEnd = markdownRunEndFinder(markdown, /[^ \t\r\n\f\v]|\n[ \t\r]*\n/g);
  return (start: number) => {
    const end = whitespaceEnd(start);
    const quote = markdown[end];
    if (quote === ")") return end + 1;
    if (end === start || (quote !== '"' && quote !== "'" && quote !== "(")) return null;
    const titleEnd =
      quote === '"' ? doubleQuoteEnd : quote === "'" ? singleQuoteEnd : parenthesisEnd;
    const quoteEnd = titleEnd(end + 1);
    if (markdown[quoteEnd] !== (quote === "(" ? ")" : quote)) return null;
    const close = titleWhitespaceEnd(quoteEnd + 1);
    return markdown[close] === ")" ? close + 1 : null;
  };
}

// micromark's own nesting limit. It also keeps link scanning linear: a scan only runs past another
// link's opening parenthesis while that parenthesis counts toward this depth.
const MAX_BARE_DESTINATION_PAREN_DEPTH = 32;

function bareMarkdownLinkDestinationEnd(markdown: string, start: number): number | null {
  // Destinations end at ASCII spaces and controls but not NUL, which micromark reads as U+FFFD.
  const delimiter = /[\x01-\x20\x7f()\\]/g;
  delimiter.lastIndex = start;
  let depth = 0;
  while (true) {
    const index = delimiter.exec(markdown)?.index ?? markdown.length;
    const char = markdown[index];
    if (char === "\\") {
      if (/[()\\]/.test(markdown[index + 1] ?? "")) delimiter.lastIndex = index + 2;
    } else if (char === "(") {
      if (depth === MAX_BARE_DESTINATION_PAREN_DEPTH) return null;
      depth += 1;
    } else if (char === ")" && depth > 0) {
      depth -= 1;
    } else {
      return depth === 0 ? index : null;
    }
  }
}

export function markdownLinkDestinationScanner(markdown: string) {
  const whitespaceEnd = markdownRunEndFinder(markdown, /[^ \t\r\n\f\v]|\n[ \t\r]*\n/g);
  const angleEnd = markdownRunEndFinder(markdown, /\\[\\<>]|[<>\r\n]/g);
  // Separate caches keep scans moving forward when angle destinations fall back to bare ones.
  const angleTail = markdownLinkTailScanner(markdown);
  const bareTail = markdownLinkTailScanner(markdown);
  return (start: number) => {
    if (markdown[start] !== "(") return null;
    const hrefStart = whitespaceEnd(start + 1);
    if (markdown[hrefStart] === "<") {
      const hrefEnd = angleEnd(hrefStart + 1);
      if (hrefEnd > hrefStart + 1 && markdown[hrefEnd] === ">") {
        const end = angleTail(hrefEnd + 1);
        if (end !== null) return { hrefStart: hrefStart + 1, hrefEnd, end };
      }
    }
    const hrefEnd = bareMarkdownLinkDestinationEnd(markdown, hrefStart);
    if (hrefEnd === null) return null;
    const end = bareTail(hrefEnd);
    return end === null ? null : { hrefStart, hrefEnd, end };
  };
}

const LINK_SCAN_BLOCK_PATTERN =
  / {4}|\t|```|~~~|#|>|\||:-|-:|[-*_=] *(?:[\r\n]|$)|(?:^|\n) {0,3}(?:[-+*]|\d{1,9}[.)])(?: |[\r\n]|$)|\[\^/;

// Code blocks keep their offsets; block boundaries end inline labels and code spans.
function linkScanSource(text: string) {
  const boundaries: number[] = [];
  if (!LINK_SCAN_BLOCK_PATTERN.test(text)) return { markdown: text, boundaries };
  let blanked = "";
  let copied = 0;
  visitMarkdownLines(text, (line, start, code, boundary) => {
    if (boundary === "around") boundaries.push(start, start + line.length);
    else if (boundary === "start") boundaries.push(start);
    if (!code) return;
    const mask = line.includes("\r") ? line.replace(/[^\r]/g, " ") : " ".repeat(line.length);
    blanked += text.slice(copied, start) + mask;
    copied = start + line.length;
  });
  return { markdown: blanked + text.slice(copied), boundaries };
}

/** Blank code blocks and code spans, keeping every offset. */
export function blankMarkdownCode(text: string): string {
  const source = normalizeLoneCarriageReturns(text);
  const { markdown } = linkScanSource(source);
  let blanked = "";
  let cursor = 0;
  visitLinkTails(source, undefined, (start, end) => {
    blanked += markdown.slice(cursor, start) + " ".repeat(end - start);
    cursor = end;
  });
  return blanked + markdown.slice(cursor);
}

// Labels may nest balanced brackets (`[the [docs] guide](...)`), and the composer escapes them
// (`[\[id\].tsx](...)`), so `\[` and `\]` never count. A blank line ends the paragraph and its labels.
function visitLinkTails(
  text: string,
  visit?: (href: string, from: number, to: number, start: number, image: boolean) => void,
  visitCode?: (start: number, end: number) => void,
) {
  const { markdown, boundaries } = linkScanSource(text);
  const scanDestination = markdownLinkDestinationScanner(markdown);
  const paragraphEnd = markdownRunEndFinder(markdown, /\n[ \t\r]*\n/g);
  // A code span closes at the next run of as many backticks in its paragraph.
  const closersByLength = new Map<number, { ends: number[]; next: number }>();
  for (const run of markdown.matchAll(/`+/g)) {
    const closers = closersByLength.get(run[0].length) ?? { ends: [], next: 0 };
    closers.ends.push(run.index + run[0].length);
    closersByLength.set(run[0].length, closers);
  }
  // Only punctuation forms an escape pair. A newline still starts a paragraph break.
  const bracket = /\\[!-/:-@[-`{-~]|!\[|[[\]]|`+|\n[ \t\r]*\n/g;
  const openers: Array<{ start: number; generation?: number }> = [];
  let generation = 0;
  let boundaryIndex = 0;
  for (let match = bracket.exec(markdown); match; match = bracket.exec(markdown)) {
    while ((boundaries[boundaryIndex] ?? Infinity) <= match.index) {
      openers.length = 0;
      boundaryIndex++;
    }
    const nextBoundary = boundaries[boundaryIndex] ?? markdown.length;
    if (match[0].startsWith("\\")) continue;
    if (match[0].startsWith("`")) {
      const length = match[0].length;
      const closers = closersByLength.get(length) ?? { ends: [], next: 0 };
      while ((closers.ends[closers.next] ?? Infinity) - length < bracket.lastIndex) closers.next++;
      const end = closers.ends[closers.next];
      if (
        end !== undefined &&
        end <= nextBoundary &&
        end - length <= paragraphEnd(bracket.lastIndex)
      ) {
        visitCode?.(match.index, end);
        bracket.lastIndex = end;
      }
    } else if (match[0].startsWith("\n")) {
      openers.length = 0;
    } else if (match[0].endsWith("[")) {
      openers.push({ start: match.index, ...(match[0] === "![" ? {} : { generation }) });
    } else if (openers.length > 0) {
      const opener = openers.pop()!;
      const image = opener.generation === undefined;
      if (!image && opener.generation !== generation) continue;
      const destination = scanDestination(match.index + 1);
      if (!destination || destination.end > nextBoundary) continue;
      // Deactivate older links without dropping enclosing image labels.
      if (!image) generation++;
      bracket.lastIndex = destination.end;
      const href = markdown.slice(destination.hrefStart, destination.hrefEnd);
      visit?.(href, match.index + 1, destination.end, opener.start, image);
    }
  }
}

/** Where each inline code span starts and ends, including spans that run over line breaks. */
export function inlineCodeRanges(text: string): ReadonlyMap<number, number> {
  const ranges = new Map<number, number>();
  visitLinkTails(normalizeLoneCarriageReturns(text), undefined, (start, end) => {
    ranges.set(start, end);
  });
  return ranges;
}

/** Where each inline image starts, leaving out escaped ones and those in code. */
export function markdownImageStarts(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  visitLinkTails(normalizeLoneCarriageReturns(text), (_href, _from, _to, start, image) => {
    if (image) starts.add(start);
  });
  return starts;
}

export function extractMarkdownLinkHrefs(text: string): string[] {
  if (!text.includes("](")) return [];
  const hrefs: Array<{ href: string; offset: number }> = [];
  visitLinkTails(normalizeLoneCarriageReturns(text), (href, from, _to, start, image) => {
    if (image) {
      while ((hrefs.at(-1)?.offset ?? -Infinity) > start) hrefs.pop();
    }
    if (href) hrefs.push({ href, offset: from });
  });
  return hrefs.map(({ href }) => href);
}

export function resolveMarkdownFileLinkTarget(
  href: string | undefined,
  cwd?: string,
  baseDir: string | undefined = cwd,
): string | null {
  return resolveMarkdownFileLink(href, cwd, baseDir)?.targetPath ?? null;
}

/** Resolves the displayed position and the editor target, which opens at the start line. */
export function resolveMarkdownFileLink(
  href: string | undefined,
  cwd?: string,
  baseDir: string | undefined = cwd,
): { sourcePath: string; targetPath: string; position: FilePathPosition } | null {
  const source = href ? parseMarkdownFileLink(href) : null;
  if (!source) return null;

  const targetPath = resolveParsedFileLinkTarget(source, cwd, baseDir);
  if (!targetPath) return null;
  return {
    sourcePath: source.path,
    targetPath,
    position: {
      ...splitFilePathPosition(targetPath),
      ...(source.endLine !== undefined ? { endLine: source.endLine } : {}),
    },
  };
}

function resolveParsedFileLinkTarget(
  target: FilePathPosition,
  cwd: string | undefined,
  baseDir: string | undefined,
): string | null {
  const pathWithPosition = formatFilePathPosition(target);
  if (!isRelativeFilePath(pathWithPosition)) {
    // Opening a network path makes Windows sign in to its host with the user's
    // NTLM credentials, so only the project's own share becomes a file link.
    return isNetworkPath(target.path) && workspaceRelativeFilePath(target.path, cwd) === null
      ? null
      : pathWithPosition;
  }
  if (!baseDir) return null;
  if (isHostPath(target.path)) return resolvePathLinkTarget(pathWithPosition, baseDir);
  return formatFilePathPosition({ ...target, path: resolveMarkdownLinkPath(target.path, baseDir) });
}

export function isWindowsDrivePathHref(href: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(safeDecodeURIComponent(href));
}

// Punctuation and symbols from CJK Symbols and Punctuation and from Halfwidth and Fullwidth Forms,
// plus the Arabic-script comma, semicolon, question mark, and full stop.
export const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;

/** Where ASCII text runs into such a mark, or -1. Unicode before it may make the mark part of the text. */
export function scriptPunctuationAfterAscii(text: string): number {
  const index = text.search(/[^!-~]/u);
  return index > 0 && SCRIPT_PUNCTUATION.test(text.charAt(index)) ? index : -1;
}

// Curly quotes and guillemets wrap a path in prose like straight quotes do, as German writes ‚…‘.
const TYPOGRAPHIC_QUOTES = `“”‘’‚‛«»„‟‹›`;
const PATH_SEPARATOR = `[,;]|${SCRIPT_PUNCTUATION.source}`;
// A separator right before a root starts the next path, so `/a.md,/b.md` is two paths.
const pathFrom = (root: string, nextRoot: string) =>
  `${root}(?:(?!(?:${PATH_SEPARATOR})(?:${nextRoot}))[^\\s<>"'${TYPOGRAPHIC_QUOTES}\`])+`;
const bareAbsolutePath = (path: string) =>
  new RegExp(`(^|[\\s(["'${TYPOGRAPHIC_QUOTES}]|${PATH_SEPARATOR})(${path})`, "gu");
const DRIVE_ROOT = "[A-Za-z]:[\\\\/]";
const FILE_URL_PREFIX = "file://";
const POSIX_ROOT = `(?:${FILE_URL_PREFIX})?\\/`;
const POSIX_PATH = pathFrom(POSIX_ROOT, POSIX_ROOT);
const BARE_ABSOLUTE_PATH = bareAbsolutePath(POSIX_PATH);
// Only a drive path splits before a drive root: POSIX allows `,a:` in a name (`/tmp/notes,a:/x.md`).
const BARE_ABSOLUTE_OR_DRIVE_PATH = bareAbsolutePath(
  `${POSIX_PATH}|${pathFrom(DRIVE_ROOT, `${POSIX_ROOT}|${DRIVE_ROOT}`)}`,
);

// Bare prose paths need a filesystem root, a position or `file://`, so `/api/users.json` stays a
// route, and a file-shaped last segment.
function bareFilePath(source: string): string | null {
  let parentheses = 0;
  let brackets = 0;
  for (const character of source) {
    if (character === "(") parentheses += 1;
    if (character === ")") parentheses -= 1;
    if (character === "[") brackets += 1;
    if (character === "]") brackets -= 1;
  }
  let end = source.length;
  while (end > 0) {
    const character = source[end - 1]!;
    if (character === ")" && parentheses < 0) parentheses += 1;
    else if (character === "]" && brackets < 0) brackets += 1;
    else if (!".,;!?:…".includes(character) && !SCRIPT_PUNCTUATION.test(character)) break;
    end -= 1;
  }
  const path = source.slice(0, end);
  // Trimming `/tmp/a/....` to `/tmp/a/` would hide its elided segment.
  if (path.endsWith("/") && source.startsWith("...", end)) return null;
  const drive = isWindowsDrivePath(path);
  const hashPosition = HASH_POSITION_PATTERN.exec(path)?.[0];
  const position = hashPosition ?? POSITION_SUFFIX_PATTERN.exec(path)?.[0];
  if (
    !drive &&
    !position &&
    !path.startsWith(FILE_URL_PREFIX) &&
    !POSIX_FILE_ROOT_PREFIXES.some((prefix) => path.startsWith(prefix))
  )
    return null;
  // Prose ends a path at whitespace, so `/Users/me/Library/Application Support/...` must not link.
  const filePath = position ? path.slice(0, -position.length) : path;
  const basename = filePath.slice(nameStart(filePath, drive));
  if (
    basename.length === 0 ||
    (!position && !hasExtensionOrIsDotfile(basename) && !EXTENSIONLESS_FILE_NAMES.has(basename))
  )
    return null;
  if (/[?#]/.test(filePath)) return null;
  const parsed = parseMarkdownFileLink(path);
  if (!parsed || isNetworkPath(parsed.path) || (hashPosition && parsed.line === undefined))
    return null;
  return path;
}

// A drive path separates with `\` as well as `/`.
const nameStart = (path: string, drive: boolean) =>
  Math.max(path.lastIndexOf("/"), drive ? path.lastIndexOf("\\") : -1) + 1;

// Full-width punctuation ends a path, except a balanced `（…）` group followed by an extension,
// which is part of the name (`plan（中文）.md`). A group after the last extension is prose.
function throughFullWidthGroups(candidate: string, cut: number): string {
  let end = cut;
  while (candidate[end] === "（") {
    let depth = 0;
    let close = -1;
    for (let i = end; close === -1 && i < candidate.length; i += 1) {
      const character = candidate[i];
      if (character === "/" || character === "\\") break;
      if (character === "（") depth += 1;
      if (character === "）" && --depth === 0) close = i;
    }
    if (close === -1 || !/^\.[a-z0-9_-]/i.test(candidate.slice(close + 1))) break;
    const next = candidate.slice(close + 1).search(SCRIPT_PUNCTUATION);
    end = next === -1 ? candidate.length : close + 1 + next;
  }
  return candidate.slice(0, end);
}

// A file name may hold a dash (`a.md—b.md`), so only a candidate that is not a file
// ends where prose runs a dash into the next word (`/src/a.ts—the handler`), at the
// last dash that leaves a file (`/tmp/draft—final.md—the latest`). Only the last few
// dashes and the first one are tried so a long run of dashes stays linear.
function bareFilePathBeforeDash(source: string): string | null {
  const start = nameStart(source, isWindowsDrivePath(source));
  let path = bareFilePath(source);
  if (path === null) {
    const dashes = [...source.slice(start).matchAll(/[\u2013\u2014]/gu)];
    const tries = dashes.length > 8 ? [dashes[0]!, ...dashes.slice(-8)] : dashes;
    for (let i = tries.length - 1; path === null && i >= 0; i -= 1) {
      path = bareFilePath(source.slice(0, start + tries[i]!.index));
    }
  }
  return path;
}

export interface AbsoluteFilePathMatch {
  readonly index: number;
  /** The path or `file:///` URL as written. */
  readonly path: string;
  /** `path` as a link destination, percent-encoded. */
  readonly href: string;
  readonly isDrivePath: boolean;
}

/** Bare absolute file paths and `file:///` URLs in prose. Drive paths (`C:\x`) count unless the
 * host cannot open them (`windowsDrivePaths: false`). Callers pass Markdown source text, where
 * `\.` is still a separator and not an escape. A path holding `*` is a glob and left out. */
export function absoluteFilePathMatches(
  text: string,
  windowsDrivePaths?: boolean,
): AbsoluteFilePathMatch[] {
  if (!text.includes("/") && (windowsDrivePaths === false || !text.includes("\\"))) {
    return [];
  }
  const paths: AbsoluteFilePathMatch[] = [];
  const pattern = windowsDrivePaths === false ? BARE_ABSOLUTE_PATH : BARE_ABSOLUTE_OR_DRIVE_PATH;
  for (const match of text.matchAll(pattern)) {
    const candidate = match[2]!;
    const cut = scriptPunctuationAfterAscii(candidate);
    const source = cut > 0 ? throughFullWidthGroups(candidate, cut) : candidate;
    const path =
      bareFilePathBeforeDash(source) ??
      (cut > 0 && source.length > cut ? bareFilePathBeforeDash(candidate.slice(0, cut)) : null);
    // Drop a glob only here: cutting `/tmp/a.md—*.log` at its dash would link another file.
    if (!path || path.includes("*")) continue;
    const isUrl = path.startsWith(FILE_URL_PREFIX);
    // A URL may encode its drive (`file:///C%3A/x`), so test the path its link opens.
    const isDrivePath = isWindowsDrivePath(
      isUrl ? (parseMarkdownFileLink(path)?.path ?? path) : path,
    );
    if (isDrivePath && windowsDrivePaths === false) continue;
    paths.push({
      index: match.index + match[1]!.length,
      path,
      // Only a URL holds escapes: `%20` in a plain path is part of the file's name.
      href: isUrl ? path : path.replaceAll("%", "%25"),
      isDrivePath,
    });
  }
  return paths;
}

// A drive path that has not reached whitespace yet: `C:`, `C:\Users\me`, `C:/work`.
export const UNFINISHED_DRIVE_PATH = /(?:^|\W)[A-Za-z]:(?:[\\/]\S*)?$/;
