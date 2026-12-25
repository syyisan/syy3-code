import { renderAssistantCitationsAsText } from "@t3tools/shared/assistantCitations";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { replaceThreadLinks } from "@t3tools/shared/threadLinks";

const ID = String.raw`[^\s<>()"'\`\\\]]+`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const HOSTED = DEFAULT_HOSTED_APP_URL.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// Any server's own address opens a thread too. There the ids tell it from other URLs.
const THREAD_ID = String.raw`(?:${UUID}|[a-z]+(?::|%3a)${ID})(?![\w/.-])`;
const THREAD_URL = [
  String.raw`t3-thread:\/\/${ID}`,
  String.raw`${HOSTED}\/threads\/${ID}`,
  String.raw`https?:\/\/[^\s/<>()"'\`\\]+\/(?:threads\/)?${UUID}\/${THREAD_ID}`,
].join("|");
const LABELLED = new RegExp(
  String.raw`\[((?:\\.|[^[\]\\\n]){0,512})\]\(<?(?:${THREAD_URL})>?(?:[ \t]+"[^"\n]*")?\)`,
  "gi",
);
const BARE = new RegExp(String.raw`<(?:${THREAD_URL})>|(?:${THREAD_URL})`, "gi");
const CITATION = new RegExp(String.raw`t3-citation:\/\/${ID}`, "gi");

const NAME = "thread";
const named = (label: string | undefined) => (label?.trim() ? label : NAME);

/** The text with each link to a thread as its label, and each quote as the words it quotes. */
export function withoutThreadLinks(text: string): string {
  if (!text.includes("://")) return text;
  // Code is literal to the first pass, so the later ones find what it left.
  return replaceThreadLinks(renderAssistantCitationsAsText(text), (_link, label) => named(label))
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
