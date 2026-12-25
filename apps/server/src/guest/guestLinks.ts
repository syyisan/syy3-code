import { renderAssistantCitationsAsText } from "@t3tools/shared/assistantCitations";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { replaceThreadLinks } from "@t3tools/shared/threadLinks";

// JSON may write a slash as `\/`.
const SLASH = String.raw`\\?\/`;
const ID = String.raw`[^\s<>()"'\`\\\]]+(?:\\\/[^\s<>()"'\`\\\]]+)*`;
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

/** The text with each link to a thread as its label, and each quote as the words it quotes. */
export function withoutThreadLinks(text: string): string {
  if (!text.includes("://") && !text.includes(":\\/\\/")) return text;
  let quoted = renderAssistantCitationsAsText(text);
  if (quoted !== text) {
    const value = parseJson(text);
    if (value !== text) quoted = JSON.stringify(mapStrings(value, withoutThreadLinks));
  }
  // Code is literal to the first pass, so the later ones find what it left.
  return replaceThreadLinks(quoted, (_link, label) => named(label))
    .replace(LABELLED, (_source, label: string) => named(label))
    .replace(BARE, NAME)
    .replace(CITATION, "quote");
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
