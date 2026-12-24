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

// Values whose shape gives them away, in either letter case.
const SHAPES = new RegExp(
  [
    /[\w.+%-]{1,64}@[\w.-]+\.[a-z]{2,}/,
    /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
    /(?:[\da-f]{0,4}:){3,7}[\da-f]{0,4}|[\da-f]{0,4}::[\da-f]{1,4}\b/,
    // Names only a private network resolves. `.env.local` and `app.local.json` are files.
    /\b[\w-]+(?:\.[\w-]+)*\.ts\.net\b/,
    /(?<![\w./\\-])[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|home\.arpa)(?![\w-]|\.\w)/,
    /(?<=:\/\/)[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|home\.arpa)(?![\w-]|\.\w)/,
    // Shell prompts: `user@host:~`, `user@host:/path` and `[user@host dir]$`.
    /\b[a-z_][\w.-]{0,63}@[a-z][\w.-]{0,253}(?=:[~/])/,
    /(?<=\[)[a-z_][\w.-]{0,63}@[a-z][\w.-]{0,253}(?=\s[^\]\n]{0,256}\][$#])/,
    /\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|xai-|gsk_|AIza|AKIA|ASIA|npm_|hf_)[\w-]{8,}/,
    /\beyJ[\w-]{8,}(?:\.[\w-]+){0,2}/,
    /\b(?:bearer\s+|[\w-]{0,64}(?:api[_-]?key|token|password|secret)\b["']?\s*[:=]\s*["']?)[\w.+/%=~-]{6,}/,
    /(?:US\$|[$€£¥])\s?\d[\d,.\u00a0\u202f]*(?:[KMB]\b)?|\b\d[\d,.\u00a0\u202f]{0,32}\s?(?:US\$|\$US\b|[$€£¥]|USD\b)/,
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "gi",
);

// The user name in a home folder's path. Case matters (`/users/42` is an API route), and a `home`
// inside a project (`src/home/page.tsx`) is no home folder. Windows names may contain spaces.
const HOME_FOLDER =
  /(?<=(?<![\w.-])\/home\/|\/Users\/|\\home\\{1,2})[^/\\\s"'`:;,<>|()[\]{}]+|(?<=[\\/]Users[\\/]{1,2})(?:[^\\/:*?"<>|\n]{1,64}(?=[\\/])|[^\\/\s:*?"'`<>|)\]]+)/g;

const NAMES_STORAGE_KEY = "t3code:broadcast-names:v1";
const StoredNames = Schema.Array(Schema.String);

/** Too common, or too public, to say anything about the user. */
const PUBLIC_NAMES = new Set(
  ["localhost", "root", "user", "home", ...Object.values(PROVIDER_DISPLAY_NAMES)].map((name) =>
    name?.toLowerCase(),
  ),
);
const MIN_NAME_LENGTH = 3;

let broadcasting = false;
let keepsNames = false;
let namePattern: RegExp | null = null;
// Only ever grows: a machine that disconnects or is renamed stays on screen in older messages.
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

/** A host as it is written, in lower case as URLs write it, and its first label alone. */
export function hostNames(host: string | null | undefined): ReadonlyArray<string> {
  // An address is hidden by its shape, and its first number names nothing.
  if (!host || /^[\d.]+$|:/.test(host)) return [];
  const first = host.split(".", 1)[0]!;
  return [host, host.toLowerCase(), first, first.toLowerCase()];
}

export function urlHostNames(url: string | null | undefined): ReadonlyArray<string> {
  if (!url || !URL.canParse(url)) return [];
  return hostNames(new URL(url).hostname);
}

/** Names of this user's machines, accounts and folders, hidden wherever they appear. */
export function rememberPrivateNames(values: Iterable<string | null | undefined>): void {
  if (!addNames(values)) return;
  if (keepsNames) storeNames();
  if (broadcasting) notify();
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

/** The parts of `text` to hide, in order and without overlaps, whatever the mode is. */
export function privateRanges(text: string): ReadonlyArray<PrivateRange> {
  const found: Array<{ start: number; end: number }> = [];
  for (const pattern of [SHAPES, HOME_FOLDER, namePattern]) {
    if (pattern === null) continue;
    for (const match of text.matchAll(pattern)) {
      if (match[0].length > 0) {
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
