import * as Effect from "effect/Effect";
import { msg } from "gt-i18n";
import { translatableError } from "./errors/translatable.ts";
import { decodeFilePreviewText, FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";

function declaresHtmlEncoding(html: string): boolean {
  // Each match consumes its whole tag: one pattern for tag and attribute rescans the page from
  // every unclosed `<meta`.
  for (const [tag] of html.matchAll(/<(?:meta|\?xml)\b[^>]*/gi)) {
    if ((tag[1] === "?" ? /\bencoding\s*=/i : /\bcharset\s*=/i).test(tag)) return true;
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
