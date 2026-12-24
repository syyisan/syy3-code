import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import {
  getLocalStorageItem,
  removeLocalStorageItem,
  setLocalStorageItem,
} from "./hooks/useLocalStorage";

/**
 * What broadcast mode hides, for everything that draws text: the page, terminals, native menus
 * and notifications. Free of settings and connection imports, so any of them can use it.
 */

const PUBLIC_HOSTS =
  "github\\.com|gitlab\\.com|bitbucket\\.org|codeberg\\.org|dev\\.azure\\.com|visualstudio\\.com|openai\\.com|chatgpt\\.com|anthropic\\.com|claude\\.ai|googleapis\\.com|google\\.com|openrouter\\.ai";

// What follows a secret's name: a quoted value up to its closing quote, or a bare one up to a space.
// Types, templates and calls in code (`token: string`, `token = getAccessToken()`) are no value.
const TYPE =
  /(?:string|number|boolean|unknown|undefined|object|buffer|symbol|required|optional|redacted|process\.env)(?=[\s,;.|)\]}[<>"'`]|$)|\$?\{/
    .source;
const CODE = `${TYPE}|${/\$\(|[=>]|[\w$.]{1,128}\([^()\n]{0,128}\)/.source}`;
const VALUE = `\\\\{0,3}(?:"(?!${TYPE})[^"\\n]{4,}|'(?!${TYPE})[^'\\n]{4,}|(?!["'\`]|${CODE})\\S{6,})`;

// Values whose shape gives them away, in either letter case. Any page text runs through these, so
// every repeat that can be retried from many places has a limit: a long line must stay linear.
const PRIVATE_SHAPES: ReadonlyArray<RegExp> = [
  // Links that pair a device, whole: their address is encoded inside.
  /\b[a-z][a-z\d+.-]{0,31}:\/\/pair\/?\?[^\s"'<>`]+/,
  /\bpairingUrl(?:=|%3D)[^\s"'<>`]+/,
  // `user:password@` and `token@` in front of a URL's host. Everyone's Git user is `git`.
  /(?<=:\/\/)(?!git@)[^\s/@?#"'<>`]{1,512}@/,
  /[\w.+%-]{1,64}(?:@|%40)[\w.-]{1,253}\.[a-z]{2,63}/,
  /(?:(?<!\w)|(?<=%[\da-f]{2}))(?:\d{1,3}\.){3}\d{1,3}\b/,
  // IPv6 in full or with `::`. Times (`10:11:12:`) and paths in code (`std::add`) are neither.
  /(?<!\w)(?:[\da-f]{1,4}:){7}[\da-f]{1,4}(?!\w)/,
  /(?<!\w)(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,4})?::(?:[\da-f]{1,4}:){0,5}(?:\d{1,3}\.){3}\d{1,3}(?!\w)/,
  /(?<!\w)(?=[a-f:]{0,40}\d)(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})?::(?:[\da-f]{1,4}(?::[\da-f]{1,4}){0,6})?(?!\w|:[\da-f:])/,
  // Network card addresses.
  /(?<![\w:])(?:[\da-f]{2}:){5}[\da-f]{2}(?![\w:])/,
  // Names only a private network resolves. `.env.local` and `app.local.json` are files,
  // and `window.local` is code.
  /(?<![\w.-])[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.ts\.net\b/,
  /(?:(?<![\w./\\-])|(?<=:\/\/))(?!(?:window|globalThis|self|this|document|process|storage|(?:chrome|browser)\.storage)\.local\b)[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.(?:local|lan|internal|home\.arpa)(?![\w-]|\.\w)/,
  // Shell prompts: `user@host:~`, `user@host:/path` and `[user@host dir]$`.
  /\b[a-z_][\w.-]{0,63}@[a-z][\w.-]{0,253}(?=:[~/])/,
  /(?<=\[)[a-z_][\w.-]{0,63}@[a-z][\w.-]{0,253}(?=\s[^\]\n]{0,256}\][$#])/,
  // Prefixes that also start ordinary names (`sk_buff_head`, `npm_config_registry`) need the
  // length or the digits of a key.
  /\bsk-(?:(?=[\w-]{0,200}\d)[\w-]{8,}|[\w-]{24,})/,
  /\bsk_(?:(?:live|test|prod)_[\w-]{8,}|[a-z\d]{20,})/,
  /\b(?:gh[pousr]_[a-z\d]{8,}|github_pat_\w{8,}|glpat-[\w-]{8,}|xox[baprs]-[\w-]{8,})/,
  /\b(?:xai-|gsk_|npm_|hf_)[a-z\d]{20,}/,
  /\beyJ[\w-]{8,}(?:\.[\w-]+){0,2}/,
  /\bbearer\s{1,8}(?:(?=[\w.+/%=~-]{0,64}\d)[\w.+/%=~-]{6,}|[\w.+/%=~-]{16,})/,
  new RegExp(
    `authorization["']?\\s{0,8}[:=]\\s{0,8}["']?(?:basic|bearer|digest|token)\\s{1,8}[^\\s"']{6,}`,
  ),
  new RegExp(
    `(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret[_-]?key|private[_-]?key|token|password|passwd|passphrase|secret|credential|pairing[ _-]?code)\\\\{0,3}["']?\\s{0,8}(?:[:=]|%3[AD])\\s{0,8}${VALUE}`,
  ),
  // `$1` and `$10` are a regular expression's groups or a script's arguments.
  /\$\s?(?:\d+(?:[,.\u00a0\u202f]\d+)+(?:[KMB]\b)?|\d{3,}(?:[KMB]\b)?|\d{1,2}[KMB]\b)/,
  /(?:US\$|[€£¥])\s?\d[\d,.\u00a0\u202f]*(?:[KMB]\b)?/,
  /(?<![\w$.,])\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|\$(?![\w{(])|[€£¥]|USD\b)/,
];
const SHAPES = new RegExp(PRIVATE_SHAPES.map((pattern) => pattern.source).join("|"), "gi");

// Cloud keys whose letter case tells them from words: `asia-northeast1-a` is a region.
const CASED_KEYS = /\b(?:(?:AKIA|ASIA)[A-Z\d]{12,}|AIza[\w-]{20,})/g;

/** `git@github.com`: everyone's user on a public forge, and no email address. */
const PUBLIC_GIT_USER = new RegExp(`^git@(?:[\\w-]+\\.)*(?:${PUBLIC_HOSTS})$`, "i");

// The user name in a home folder's path. Case matters (`/users/42` is an API route), and a `home`
// inside a project (`src/home/page.tsx`) is no home folder. Windows names may contain spaces.
const HOME_FOLDER =
  /(?<=(?<![\w.-])\/home\/|\/Users\/|\\home\\{1,2})[^/\\\s"'`:;,<>|()[\]{}]+|(?<=[\\/]Users[\\/]{1,2})(?:[^\\/:*?"<>|\n]{1,64}(?=[\\/])|[^\\/\s:*?"'`<>|)\]]+)/g;

const NAMES_STORAGE_KEY = "t3code:broadcast-names:v1";
const StoredNames = Schema.Array(Schema.String);

/** Too common, or too public, to say anything about the user. */
const PUBLIC_NAMES = new Set(
  [
    "localhost",
    "root",
    "user",
    "home",
    "git",
    "admin",
    "ubuntu",
    "debian",
    "ec2-user",
    ...Object.values(PROVIDER_DISPLAY_NAMES),
  ].map((name) => name?.toLowerCase()),
);
/** First labels that say what a host does. Hiding them would hide ordinary words. */
const COMMON_LABELS = new Set(
  "api app apps auth backend chat cloud code data demo dev git host http https login mail main proxy server ssh staging test web work www".split(
    " ",
  ),
);
const PUBLIC_HOST = new RegExp(`(?:^|\\.)(?:${PUBLIC_HOSTS})$`, "i");
const MIN_NAME_LENGTH = 3;

let broadcasting = false;
let keepsNames = false;
let namePattern: RegExp | null = null;
// Only grows while the mode is on: a machine that disconnects or is renamed stays on screen in older messages.
const names = new Set<string>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

function addNames(values: Iterable<string | null | undefined>): boolean {
  const count = names.size;
  for (const value of values) {
    const name = value?.trim();
    if (!name || name.length < MIN_NAME_LENGTH || PUBLIC_NAMES.has(name.toLowerCase())) continue;
    names.add(name);
  }
  if (names.size === count) return false;
  // Longest first, so a name that contains another is hidden whole. A name only counts as a word
  // of its own, and scripts without spaces have no word edge to ask for.
  const alternatives = [...names]
    .toSorted((left, right) => right.length - left.length)
    .map(
      (name) =>
        (/^[a-z0-9]/i.test(name) ? "(?<![A-Za-z0-9])" : "") +
        name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") +
        (/[a-z0-9]$/i.test(name) ? "(?![A-Za-z0-9])" : ""),
    );
  namePattern = new RegExp(alternatives.join("|"), "g");
  return true;
}

function storeNames() {
  try {
    setLocalStorageItem(NAMES_STORAGE_KEY, [...names], StoredNames);
  } catch {
    // Without storage the next load learns the names again as its connections open.
  }
}

/** Whether everyone uses this host, so its name says nothing about the user. */
export const isPublicHost = (host: string): boolean => PUBLIC_HOST.test(host);

/** A host as it is written, and in lower case as URLs write it. */
export function fullHostNames(host: string | null | undefined): ReadonlyArray<string> {
  // An address is hidden by its shape.
  if (!host || /^[\d.]+$|:/.test(host) || isPublicHost(host)) return [];
  return [host, host.toLowerCase()];
}

/** A machine of the user's own: its first label alone is its name too. */
export function hostNames(host: string | null | undefined): ReadonlyArray<string> {
  const full = fullHostNames(host);
  const first = full[0]?.split(".", 1)[0];
  if (first === undefined || COMMON_LABELS.has(first.toLowerCase())) return full;
  return [...full, first, first.toLowerCase()];
}

const urlHostname = (url: string | null | undefined): string | null =>
  url && URL.canParse(url) ? new URL(url).hostname : null;

export const urlHostNames = (url: string | null | undefined) => hostNames(urlHostname(url));

/** A service's address, such as an API's: `api.example.com` must not hide every `api`. */
export const urlFullHostNames = (url: string | null | undefined) => fullHostNames(urlHostname(url));

/**
 * Names of this user's machines, accounts and folders, hidden wherever they appear. Forgotten when
 * the mode is turned off, so whoever knows names hands them over again when it is turned on.
 */
export function rememberPrivateNames(values: Iterable<string | null | undefined>): void {
  if (!broadcasting || !addNames(values)) return;
  if (keepsNames) storeNames();
  notify();
}

/** Hides from here on, with the names an earlier session stored while it was hiding. */
export function startBroadcastMask(): void {
  try {
    addNames(getLocalStorageItem(NAMES_STORAGE_KEY, StoredNames) ?? []);
  } catch {
    // Unreadable names are learned again.
  }
  broadcasting = true;
  notify();
}

/**
 * Sets the mode once the saved setting is known. Names are stored only while it is on, so a
 * reload can hide them before any machine answers.
 */
export function setBroadcastMask(enabled: boolean): void {
  keepsNames = enabled;
  if (enabled) {
    storeNames();
  } else {
    names.clear();
    namePattern = null;
    try {
      removeLocalStorageItem(NAMES_STORAGE_KEY);
    } catch {
      // Nothing was stored either.
    }
  }
  if (broadcasting === enabled) return;
  broadcasting = enabled;
  notify();
}

export const isBroadcastMasking = (): boolean => broadcasting;

/** Runs when the mode or the known names change. */
export function subscribeBroadcastMask(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export interface PrivateRange {
  readonly start: number;
  readonly end: number;
}

/**
 * QR codes drawn with block characters, as `syy3code pair` prints them, line by line. One line is
 * enough to tell: it can scroll in alone, and lines seen one after another make up the code. Its
 * neighbours made of the same characters belong to it, such as the short end of a wrapped line.
 */
export function qrRanges(text: string): ReadonlyArray<PrivateRange> {
  if (!/[▀▄█]/.test(text)) return [];
  const lines: Array<{ start: number; end: number; code: boolean } | null> = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const drawn = /[▀▄█](?:[▀▄█ \u00a0]*[▀▄█])?/g;
    let longest: RegExpExecArray | null = null;
    for (const match of line.matchAll(drawn)) {
      if (longest === null || match[0].length > longest[0].length) longest = match;
    }
    if (longest === null) lines.push(null);
    else {
      let changes = 0;
      for (let index = 1; index < longest[0].length; index += 1) {
        if (longest[0][index] !== longest[0][index - 1]) changes += 1;
      }
      const start = offset + longest.index;
      // A progress bar or a border repeats one character.
      const code = longest[0].length >= 15 && changes >= 5;
      lines.push({ start, end: start + longest[0].length, code });
    }
    offset += line.length + 1;
  }
  const spread = (index: number, step: 1 | -1) => {
    for (let next = index + step; lines[next] && !lines[next]!.code; next += step) {
      lines[next]!.code = true;
    }
  };
  for (const [index, line] of lines.entries()) {
    if (!line?.code) continue;
    spread(index, -1);
    spread(index, 1);
  }
  return lines.flatMap((line) => (line?.code ? [{ start: line.start, end: line.end }] : []));
}

/** The parts of `text` to hide, in order and without overlaps, whatever the mode is. */
export function privateRanges(text: string): ReadonlyArray<PrivateRange> {
  const found = qrRanges(text).map((range) => ({ ...range }));
  for (const pattern of [SHAPES, CASED_KEYS, HOME_FOLDER, namePattern]) {
    if (pattern === null) continue;
    for (const match of text.matchAll(pattern)) {
      if (match[0].length > 0 && !PUBLIC_GIT_USER.test(match[0])) {
        found.push({ start: match.index, end: match.index + match[0].length });
      }
    }
  }
  if (found.length < 2) return found;
  found.sort((left, right) => left.start - right.start);
  const merged = [found[0]!];
  for (const range of found.slice(1)) {
    const last = merged.at(-1)!;
    if (range.start > last.end) merged.push(range);
    else last.end = Math.max(last.end, range.end);
  }
  return merged;
}

const REPLACEMENT = "•••";

/** `text` with its private parts replaced, for places that cannot paint over them. */
export function redactPrivateText(text: string): string {
  let result = "";
  let index = 0;
  for (const { start, end } of privateRanges(text)) {
    result += text.slice(index, start) + REPLACEMENT;
    index = end;
  }
  return result + text.slice(index);
}

/** `text` for a native menu or another surface outside the page, redacted while broadcasting. */
export const broadcastSafeText = (text: string): string =>
  broadcasting ? redactPrivateText(text) : text;
