import { renderAssistantCitationsAsText } from "@t3tools/shared/assistantCitations";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { replaceThreadLinks } from "@t3tools/shared/threadLinks";

// JSON may write a slash as `\/`.
const SLASH = String.raw`\\?\/`;
// Markdown may escape an id's punctuation, which JSON never does.
const ID = String.raw`[^\s<>()"'\`\\\]]+(?:(?:\\\/|(?:\\[-._~:%])+)[^\s<>()"'\`\\\]]+)*`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const HOSTED = DEFAULT_HOSTED_APP_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", SLASH);
// Any server's own address opens a thread too. There the ids tell it from other URLs.
const THREAD_ID = String.raw`(?:${UUID}(?:-[\w-]*)?|[a-z]+(?::|%3a)${ID})(?:${SLASH})?(?![\w/-]|\\\/|\.\w)`;
const THREAD_URL = [
  String.raw`t3-thread:${SLASH}${SLASH}${ID}`,
  String.raw`${HOSTED}${SLASH}threads${SLASH}${ID}`,
  String.raw`https?:${SLASH}${SLASH}[^\s/<>()"'\`\\]+${SLASH}(?:threads${SLASH})?${UUID}${SLASH}${THREAD_ID}`,
].join("|");
const LABELLED = new RegExp(
  String.raw`\[((?:\\.|[^[\]\\\n]){0,512})\]\(<?(?:${THREAD_URL})>?(?:[ \t]+"[^"\n]*")?\)`,
  "gi",
);
const BARE = new RegExp(String.raw`<(?:${THREAD_URL})>|(?:${THREAD_URL})`, "gi");
const CITATION = new RegExp(String.raw`t3-citation:${SLASH}${SLASH}${ID}`, "gi");

const NAME = "thread";
const named = (label: string | undefined) => (label?.trim() ? label : NAME);

/** JSON text as its value, so words put into one of its strings are escaped; anything else as is. */
function parseJson(text: string): unknown {
  if (!/^\s*[[{"]/.test(text)) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The latest text and its result: a message and its turn item carry the same text. */
let latest: { readonly text: string; readonly shown: string } | undefined;

/**
 * The text with each link to a thread as its label, and each quote as the words it quotes.
 * `streaming` text is read whole again for each chunk, so it is only scanned, not parsed. That can
 * leave a link's label unfinished, but the last passes still replace every address.
 */
export function withoutThreadLinks(text: string, { streaming = false } = {}): string {
  if (!text.includes("://") && !text.includes(":\\/\\/")) return text;
  if (streaming) return replaceLinks(text, true);
  if (latest?.text !== text) latest = { text, shown: replaceLinks(text, false) };
  return latest.shown;
}

function replaceLinks(text: string, scanOnly: boolean): string {
  let quoted = renderAssistantCitationsAsText(text);
  if (quoted !== text) {
    const value = parseJson(text);
    if (value !== text)
      quoted = JSON.stringify(mapStrings(value, (entry) => replaceLinks(entry, scanOnly)));
  }
  // Code is literal to the first pass, so the later ones find what it left.
  return replaceThreadLinks(quoted, (_link, label) => named(label), { scanOnly })
    .replace(LABELLED, (_source, label: string) => named(label))
    .replace(BARE, NAME)
    .replace(CITATION, "quote");
}

const LINK_CHARACTER = String.raw`[^\s<>()"'\`\]]`;
const LINK_START = new RegExp(String.raw`(?:https?|t3-thread|t3-citation):${SLASH}${SLASH}`, "i");
const LINK_STARTS = ["http", "https", "t3-thread", "t3-citation"].flatMap((scheme) => [
  `${scheme}://`,
  `${scheme}:\\/\\/`,
]);
const LONGEST_LINK_START = Math.max(...LINK_STARTS.map((start) => start.length));
const LABEL_BEFORE = /\[(?:\\.|[^[\]\\\n]){0,512}\]\(<?$/;
const LINK_REST = new RegExp(`^${LINK_CHARACTER}+`);

/** Where a link that more text could go on with starts, or the text's length. */
function unfinishedLink(text: string): number {
  const isLinkCharacter = new RegExp(LINK_CHARACTER);
  let run = text.length;
  while (run > 0 && isLinkCharacter.test(text[run - 1]!)) run -= 1;
  const last = text.slice(run);
  const found = last.search(LINK_START);
  let start = found === -1 ? text.length : run + found;
  if (found === -1) {
    for (let length = Math.min(last.length, LONGEST_LINK_START); length > 0; length -= 1) {
      const end = last.slice(-length).toLowerCase();
      if (!LINK_STARTS.some((linkStart) => linkStart.startsWith(end))) continue;
      start = text.length - length;
      break;
    }
  }
  if (start === text.length) return start;
  const label = LABEL_BEFORE.exec(text.slice(Math.max(0, start - 1100), start));
  return label === null ? start : start - label[0].length;
}

/** The longest unfinished link kept back. The rest of a longer one is dropped until it ends. */
const MAX_HELD_LINK = 4096;

/** `withoutThreadLinks` for text that arrives in parts, which can end anywhere in a link. */
export function threadLinkFilter() {
  let held = "";
  let dropping = false;
  return {
    /** A part's text, or everything still held too when `last`. `restart` forgets what came before. */
    next(part: string, { restart, last }: { restart: boolean; last: boolean }): string {
      if (restart) {
        held = "";
        dropping = false;
      }
      let text = held + part;
      held = "";
      if (dropping) {
        text = text.replace(LINK_REST, "");
        if (text === "") return "";
        dropping = false;
      }
      if (last) return withoutThreadLinks(text);
      const start = unfinishedLink(text);
      if (text.length - start > MAX_HELD_LINK) {
        dropping = true;
        return withoutThreadLinks(text);
      }
      held = text.slice(start);
      return withoutThreadLinks(text.slice(0, start));
    },
  };
}

/** `value` with `replace` applied to every string in it, sharing whatever did not change. */
export function mapStrings<T>(value: T, replace: (text: string) => string): T {
  if (typeof value === "string") return replace(value) as T;
  if (Array.isArray(value)) {
    const mapped = value.map((entry: unknown) => mapStrings(entry, replace));
    return mapped.some((entry, index) => entry !== value[index]) ? (mapped as T) : value;
  }
  // Dates and other class instances hold no text.
  if (
    typeof value !== "object" ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return value;
  const entries = Object.entries(value);
  const mapped = entries.map(([key, entry]) => [key, mapStrings(entry, replace)] as const);
  return mapped.some(([, entry], index) => entry !== entries[index]![1])
    ? (Object.fromEntries(mapped) as T)
    : value;
}
