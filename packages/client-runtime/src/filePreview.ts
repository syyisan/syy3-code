import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import { decodeFilePreviewText, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";

// Only a quote at the start of a value can hide a tag boundary. Consume unquoted values
// through their delimiter so an embedded '=' cannot restart a value on backtracking.
const HTML_ATTRIBUTE_VALUE = String.raw`"[^"]*"|'[^']*'|[^\s"'<>][^\s<>]*(?=[\s<>]|$)`;
const HTML_TAG_BODY = String.raw`(?:[^=<>]|=\s*(?:${HTML_ATTRIBUTE_VALUE}|(?=>)))*`;
// Text-only elements can contain literal comment syntax without opening an HTML comment.
const HTML_MARKUP = new RegExp(
  [
    String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))`,
    String.raw`<(title|textarea|script|style|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_BODY}>[\s\S]*?(?:<\/\1(?=[\s/>])[^>]*(?:>|$)|$)`,
    String.raw`<(\?xml|[a-z][^\s"'<>/]*)(?=[\s/>]|$)(${HTML_TAG_BODY})`,
  ].join("|"),
  "gi",
);
const HTML_ATTRIBUTE = new RegExp(
  String.raw`([^\s<>/=]+)(?:\s*=\s*(${HTML_ATTRIBUTE_VALUE}))?`,
  "g",
);

function htmlTagAttributes(body: string) {
  const attributes = new Map<string, string>();
  for (const [, name, value] of body.matchAll(HTML_ATTRIBUTE)) {
    if (name === undefined || value === undefined) continue;
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, value.replace(/^(["'])([\s\S]*)\1$/, "$2"));
  }
  return attributes;
}

function metaTagDeclaresEncoding(body: string): boolean {
  const attributes = htmlTagAttributes(body);
  // The http-equiv value stays unread: browsers decode entities in it, so it may not say Content-Type.
  return (
    attributes.has("charset") ||
    (attributes.has("http-equiv") && /\bcharset\s*=/i.test(attributes.get("content") ?? ""))
  );
}

function declaresHtmlEncoding(html: string): boolean {
  // Most undeclared pages never mention an encoding, so they skip the walk over every tag.
  if (!/\b(?:charset|encoding)\s*=/i.test(html)) return false;
  for (const [, , name, body = ""] of html.matchAll(HTML_MARKUP)) {
    const kind = name?.toLowerCase();
    if (kind === "meta" && metaTagDeclaresEncoding(body)) return true;
    if (kind === "?xml" && htmlTagAttributes(body).has("encoding")) return true;
  }
  return false;
}

/**
 * The text of a UTF-8 page that declares no encoding, which browsers read as Windows-1252. Null for
 * any other page. A declaration wins over valid UTF-8 bytes: ISO-2022-JP is all ASCII.
 */
export function decodeUndeclaredUtf8Html(
  bytes: ArrayBuffer | Uint8Array<ArrayBuffer>,
): string | null {
  try {
    const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return declaresHtmlEncoding(html) ? null : html;
  } catch {
    return null;
  }
}

const RETRY_DELAY_MS = 2_000;

/** Failures another download cannot change: the host refused the file, or its bytes are not text. */
const finalErrors = new WeakSet<Error>();

/** Runs `download` once more when it fails, after a wait: at once, the connection is still down. */
export async function downloadWithRetry<T>(
  download: (isRetry: boolean) => Promise<T>,
  options: {
    readonly signal: AbortSignal;
    readonly canRetry?: (cause: unknown) => boolean;
  },
): Promise<T> {
  const { signal, canRetry = () => true } = options;
  try {
    return await download(false);
  } catch (cause) {
    const isFinal = cause instanceof Error && finalErrors.has(cause);
    if (signal.aborted || isFinal || !canRetry(cause)) throw cause;
  }
  await Effect.runPromise(Effect.sleep(RETRY_DELAY_MS), { signal });
  return download(true);
}

/** Consume only a bounded prefix, even when a host ignores the requested HTTP range. */
export async function readFilePreviewResponse(
  response: Pick<Response, "ok" | "body"> & Partial<Pick<Response, "status">>,
  signal: AbortSignal,
) {
  if (!response.ok) {
    // A streamed error body holds the connection open until GC otherwise.
    void response.body?.cancel().catch(() => undefined);
    const error = translatableError(msg("The file could not be loaded. Reconnect and try again."));
    // A 5xx is no refusal: a tunnel answers with one while its host is away.
    if (response.status !== undefined && response.status >= 400 && response.status < 500)
      finalErrors.add(error);
    throw error;
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  const limit = FILE_TEXT_PREVIEW_MAX_BYTES + 1;
  const reader = response.body?.getReader();
  if (!reader)
    throw translatableError(msg("Streaming file previews are unavailable in this runtime."));
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < limit) {
      if (signal.aborted) throw translatableError(msg("Preview cancelled."));
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value.subarray(0, limit - length);
      chunks.push(chunk);
      length += chunk.length;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel();
  }
  if (signal.aborted) throw translatableError(msg("Preview cancelled."));
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return decodeFilePreviewText(bytes);
  } catch (cause) {
    if (cause instanceof Error) finalErrors.add(cause);
    throw cause;
  }
}
