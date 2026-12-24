import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Nodes } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { DEFAULT_HOSTED_APP_URL } from "./connectAuth.ts";
import { UNFINISHED_DRIVE_PATH } from "./markdownLinks.ts";
import { remarkKeepWindowsPaths } from "./markdownWindowsPaths.ts";
import { parseUrl } from "./url.ts";

export const THREAD_LINK_PROTOCOL = "t3-thread";
const V1_PREFIX = `${THREAD_LINK_PROTOCOL}://v1/`;
const V2_PREFIX = `${THREAD_LINK_PROTOCOL}://v2/`;
const HOSTED_PREFIX = `${DEFAULT_HOSTED_APP_URL}/threads/`;
const HOSTED_SEGMENT = "[A-Za-z0-9_%-]+";
const HOSTED_LINK = `${HOSTED_PREFIX.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}${HOSTED_SEGMENT}/${HOSTED_SEGMENT}`;
const THREAD_HREF = String.raw`t3-thread:\/\/v[12]\/`;
// Unescaped brackets end a label, so consecutive unclosed brackets cannot restart a long scan.
// Code spans and tags bind tighter than brackets, so a label holds them whole; a ` or < that opens
// neither is text.
const LABEL = String.raw`(?:\\[^\n]|[^\\[\]\n<\`]|\`[^\n\`]*\`|\`(?![^\n\`]*\`)|<[A-Za-z/!?][^[<>\n]*>|<(?![A-Za-z/!?][^<>\n]*>))*`;
// GFM autolinks drop these after a URL, so a `?` followed only by them ends a sentence.
const TRAILING_PUNCTUATION = String.raw`?!.,:;*_~'")`;
// A query may start with any script's letters (`?項目=値`), but not with CJK or typographic marks,
// which end the sentence the `?` belongs to.
const UNICODE_QUERY = String.raw`\?[${TRAILING_PUNCTUATION}]*[^\x00-\x7F\s\u2010-\u203A\u3000-\u303F\uFF00-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65«»،؛؟۔]`;
// Earlier alternatives claim text so later ones cannot match inside it: an escaped character opens
// nothing, code is literal, and a link to anywhere else keeps a thread URL in its label or href.
const THREAD_LINK_OUTSIDE_CODE = new RegExp(
  [
    String.raw`\\[!-/:-@[-\`{-~]`,
    String.raw`(?<fence>(\`{3,}|~{3,})[\s\S]*?(?:\2|$))`,
    String.raw`(?<span>(\`+)[^\n]*?\4)`,
    // A labeled link's destination may be angle-bracketed, as CommonMark allows: [label](<href>).
    String.raw`\[(?<label>${LABEL})\]\((?:<(?<angleHref>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>|(?<href>${THREAD_HREF}[^\s>)]+|${HOSTED_LINK}))\)`,
    String.raw`\[${LABEL}\]\((?:<[^<>\n]*>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)`,
    String.raw`<(?<autolink>${THREAD_HREF}[^\s<>]+|${HOSTED_LINK})>`,
    // After a URL character the hosted link is part of a longer URL, such as a redirect target. Before
    // one, even past trailing punctuation or an entity GFM drops, the URL runs on past the thread ID.
    // The ID is taken whole first, so a long run of `_` is not rescanned from each of its characters.
    String.raw`(?<![A-Za-z0-9%/?#=&@+-])(?<bare>${HOSTED_LINK})(?![A-Za-z0-9_%-])(?!${UNICODE_QUERY})(?!(?:[${TRAILING_PUNCTUATION}]|&[A-Za-z]+;)*(?:[\w%/#+=@$-]|&(?![A-Za-z]+;)))`,
  ].join("|"),
  "g",
);

const decodeThreadId = Schema.decodeUnknownOption(ThreadId);
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);

/** A v1 link names no environment; the message's own, or a unique match, stands in. */
export interface ThreadLink {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
}

// Escapes even URL-safe punctuation, so a sentence's closing period never reads as part of an id.
const hostedSegment = (id: string) =>
  encodeURIComponent(id).replace(
    /[.!~*'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Opens the thread from anywhere: the hosted app offers the desktop app, the mobile app, or itself. */
export function hostedThreadLink(ref: ScopedThreadRef, origin = DEFAULT_HOSTED_APP_URL): string {
  const path = `/threads/${hostedSegment(ref.environmentId)}/${hostedSegment(ref.threadId)}`;
  return new URL(path, origin).toString();
}

const HOSTED_PATH = new RegExp(`^(${HOSTED_SEGMENT})/(${HOSTED_SEGMENT})$`);

function parseHostedThreadLinkPath(path: string): ThreadLink | null {
  const match = HOSTED_PATH.exec(path);
  if (!match) return null;
  try {
    const environmentId = Option.getOrNull(decodeEnvironmentId(decodeURIComponent(match[1]!)));
    const threadId = Option.getOrNull(decodeThreadId(decodeURIComponent(match[2]!)));
    return environmentId === null || threadId === null ? null : { environmentId, threadId };
  } catch {
    return null;
  }
}

// First path segments the web app or its server serve as something other than `/$env/$thread`.
const NON_THREAD_SEGMENTS = new Set([
  "api",
  "assets",
  "attachments",
  "draft",
  "inference",
  "mcp",
  "oauth",
  "projects",
  "settings",
  "ws",
]);

function parseAppThreadLink(href: string, appOrigins: ReadonlyArray<string>): ThreadLink | null {
  const url = parseUrl(href);
  // Opaque origins all serialize as "null", so they never name an app.
  if (!url || url.origin === "null" || url.search || url.hash) return null;
  if (!appOrigins.some((origin) => parseUrl(origin)?.origin === url.origin)) return null;
  if (url.pathname.startsWith("/threads/")) {
    return parseHostedThreadLinkPath(url.pathname.slice("/threads/".length));
  }
  const path = url.pathname.slice(1);
  return NON_THREAD_SEGMENTS.has(path.slice(0, path.indexOf("/")))
    ? null
    : parseHostedThreadLinkPath(path);
}

/**
 * The ids as written. Thread ids can hold percent escapes of their own, so they are not decoded,
 * except in a hosted link, which escapes them itself. `appOrigins` are origins serving T3 Code
 * (the page's own, a self-hosted server's), whose thread routes are hosted links too.
 */
export function parseThreadLinkHref(
  href: string,
  appOrigins: ReadonlyArray<string> = [],
): ThreadLink | null {
  if (href.startsWith(HOSTED_PREFIX)) {
    return parseHostedThreadLinkPath(href.slice(HOSTED_PREFIX.length));
  }
  if (appOrigins.length > 0 && /^https?:/i.test(href)) return parseAppThreadLink(href, appOrigins);
  if (href.startsWith(V1_PREFIX)) {
    const threadId = Option.getOrNull(decodeThreadId(href.slice(V1_PREFIX.length)));
    return threadId === null ? null : { environmentId: null, threadId };
  }
  if (!href.startsWith(V2_PREFIX)) return null;
  const path = href.slice(V2_PREFIX.length);
  const slash = path.indexOf("/");
  if (slash < 0) return null;
  const environmentId = Option.getOrNull(decodeEnvironmentId(path.slice(0, slash)));
  const threadId = Option.getOrNull(decodeThreadId(path.slice(slash + 1)));
  return environmentId === null || threadId === null ? null : { environmentId, threadId };
}

function percentDecodedThreadLinkId(threadId: ThreadId): ThreadId | null {
  try {
    const decoded = decodeURIComponent(threadId);
    return decoded === threadId ? null : Option.getOrNull(decodeThreadId(decoded));
  } catch {
    return null;
  }
}

/** The threads a link can name, in its own environment or else the message's: as written, then decoded. */
export function threadLinkCandidates(
  link: ThreadLink,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const environmentId = link.environmentId ?? messageEnvironmentId;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  const written = { environmentId, threadId: link.threadId };
  return decodedId === null ? [written] : [written, { environmentId, threadId: decodedId }];
}

/** A v1 link its message's environment lacks opens a unique match elsewhere; a v2 link never does. */
export function guessThreadLinkRef(
  link: ThreadLink,
  refs: ReadonlyArray<ScopedThreadRef>,
): ScopedThreadRef | null {
  if (link.environmentId !== null) return null;
  const decodedId = percentDecodedThreadLinkId(link.threadId);
  for (const threadId of decodedId === null ? [link.threadId] : [link.threadId, decodedId]) {
    let match: ScopedThreadRef | null = null;
    for (const ref of refs) {
      if (ref.threadId !== threadId) continue;
      if (match !== null) return null;
      match = ref;
    }
    if (match !== null) return match;
  }
  return null;
}

function threadLinkHref(link: ThreadLink): string {
  return link.environmentId === null
    ? `${V1_PREFIX}${link.threadId}`
    : `${V2_PREFIX}${link.environmentId}/${link.threadId}`;
}

// A label is plain text, such as a thread's title: escaped, its brackets, backslashes and inline
// markup show as written. A label already written as Markdown is read with `threadLinkLabelText`.
// Renderers keep escapes inside a drive path literally (`remarkKeepWindowsPaths`), so there
// characters are written as character references instead.
const linkLabel = (label: string | undefined) =>
  label
    ?.replace(/\s+/g, " ")
    .trim()
    .replace(/[[\]\\*_`~<&|$]/g, (character, index: number, text: string) =>
      UNFINISHED_DRIVE_PATH.test(text.slice(text.lastIndexOf(" ", index) + 1, index))
        ? `&#${character.charCodeAt(0)};`
        : `\\${character}`,
    );

const LABEL_SYNTAX = /[\\&*_`~<[]/;
const plainText = (node: Nodes): string =>
  node.type === "break"
    ? " "
    : "value" in node
      ? node.value
      : "children" in node
        ? node.children.map(plainText).join("")
        : "alt" in node
          ? (node.alt ?? "")
          : "";

const labelParser = unified().use(remarkParse).use(remarkGfm).use(remarkKeepWindowsPaths);

/** A written label as the text a Markdown renderer shows: escapes, entities and emphasis resolved. */
export function threadLinkLabelText(label: string): string {
  if (!LABEL_SYNTAX.test(label)) return label;
  // Parsed as link text, as the renderer reads it, so a label starting `#` or `-` stays inline.
  const link = labelParser.parse(`[${label}](x)`).children[0];
  const text = link?.type === "paragraph" ? link.children[0] : undefined;
  return text?.type === "link" ? plainText(text) : label;
}

/** Without a label, an autolink: clients show the thread's current title. */
export function formatThreadLink(ref: ThreadLink, label?: string): string {
  const cleaned = linkLabel(label);
  const href = threadLinkHref(ref);
  const destination = /[()]/.test(href) ? `<${href}>` : href;
  return cleaned ? `[${cleaned}](${destination})` : `<${href}>`;
}

/** What a person copies out of syy3code: a Markdown link that opens the thread anywhere. */
export function formatHostedThreadLink(
  ref: ScopedThreadRef,
  label: string,
  origin?: string,
): string {
  const href = hostedThreadLink(ref, origin);
  const cleaned = linkLabel(label);
  return cleaned ? `[${cleaned}](${href})` : href;
}

export function hasThreadLinks(markdown: string): boolean {
  return markdown.includes(`${THREAD_LINK_PROTOCOL}://v`) || markdown.includes(HOSTED_PREFIX);
}

/** Every thread the markdown's links can name, so their titles are keyed reads. */
export function threadLinkRefs(
  markdown: string,
  messageEnvironmentId: EnvironmentId,
): ReadonlyArray<ScopedThreadRef> {
  const refs = new Map<string, ScopedThreadRef>();
  // Hermes' matchAll yields matches without `groups`; exec keeps them.
  const pattern = new RegExp(THREAD_LINK_OUTSIDE_CODE);
  for (let match = pattern.exec(markdown); match !== null; match = pattern.exec(markdown)) {
    const href =
      match.groups?.angleHref ?? match.groups?.href ?? match.groups?.autolink ?? match.groups?.bare;
    const link = href === undefined ? null : parseThreadLinkHref(href);
    if (link === null) continue;
    for (const ref of threadLinkCandidates(link, messageEnvironmentId)) {
      refs.set(`${ref.environmentId}/${ref.threadId}`, ref);
    }
  }
  return [...refs.values()];
}

/** Rewrites each link outside code `replace` answers for. `label` is a Markdown link's own text. */
export function replaceThreadLinks(
  markdown: string,
  replace: (link: ThreadLink, label: string | undefined) => string | undefined,
): string {
  if (!hasThreadLinks(markdown)) return markdown;
  return markdown.replace(THREAD_LINK_OUTSIDE_CODE, (source, ...args) => {
    const groups = args.at(-1) as Partial<
      Record<"angleHref" | "href" | "autolink" | "bare" | "label", string>
    >;
    const href = groups.angleHref ?? groups.href ?? groups.autolink ?? groups.bare;
    const link = href === undefined ? null : parseThreadLinkHref(href);
    return (link && replace(link, groups.label)) ?? source;
  });
}
