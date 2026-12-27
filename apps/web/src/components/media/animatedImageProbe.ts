import {
  type AnimatedImageFormat,
  animatedImageFormatFromName,
  gifDeclaresLoop,
  mayBeAnimatedImage,
  readAnimatedImageFormat,
} from "@t3tools/shared/animatedImage";

export interface AnimatedImageSource {
  readonly src: string | Blob;
  /** Defaults to the last part of the URL's path. */
  readonly name?: string | undefined;
  readonly mimeType?: string | undefined;
  /** An image from another site: its name decides, so nothing is requested from there. */
  readonly external?: boolean | undefined;
}

/** Holds the header of every format, and what comes before a typical PNG's pixels. */
const HEAD_BYTES = 4 * 1024;
/** A GIF tells whether it moves only after its first frame. */
const MAX_BYTES = 1024 * 1024;
const MAX_REMEMBERED_URLS = 500;

const NOT_ANIMATED = Promise.resolve(null);
const formatsByUrl = new Map<string, Promise<AnimatedImageFormat | null>>();
const formatsByBlob = new WeakMap<Blob, Promise<AnimatedImageFormat | null>>();

export function animatedImageFormat({
  src,
  name,
  mimeType,
  external,
}: AnimatedImageSource): Promise<AnimatedImageFormat | null> {
  if (typeof src !== "string") {
    if (!mayBeAnimatedImage({ name: name ?? "", mimeType: mimeType ?? src.type })) {
      return NOT_ANIMATED;
    }
    let format = formatsByBlob.get(src);
    if (format === undefined) {
      format = readParts(async (start, end) => ({
        body: src.slice(start, end).stream(),
        partial: true,
      })).catch(() => null);
      formatsByBlob.set(src, format);
    }
    return format;
  }
  if (/^data:/i.test(src)) return Promise.resolve(readDataUrl(src));
  const fileName = name ?? urlFileName(src);
  if (external && !/^blob:/i.test(src)) {
    return Promise.resolve(animatedImageFormatFromName(fileName));
  }
  if (!mayBeAnimatedImage({ name: fileName, mimeType })) return NOT_ANIMATED;
  const url = src.split("#", 1)[0]!;
  const known = formatsByUrl.get(url);
  // Set again on a hit, so the entry dropped at the cap is the least recently used one.
  if (known) formatsByUrl.delete(url);
  const format =
    known ??
    readParts((start, end) => fetchPart(url, start, end)).catch(() => {
      formatsByUrl.delete(url);
      return null;
    });
  formatsByUrl.set(url, format);
  if (formatsByUrl.size > MAX_REMEMBERED_URLS) {
    formatsByUrl.delete(formatsByUrl.keys().next().value!);
  }
  return format;
}

function urlFileName(url: string): string {
  const segment = url.split(/[?#]/, 1)[0]!.split("/").at(-1)!;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

interface ImagePart {
  readonly body: ReadableStream<Uint8Array>;
  /** Whether `body` stops at the requested end instead of running to the end of the file. */
  readonly partial: boolean;
}

async function fetchPart(url: string, start: number, end: number): Promise<ImagePart | null> {
  const response = await fetch(url, { headers: { range: `bytes=${start}-${end - 1}` } });
  if (response.status === 416) return null;
  if (!response.ok || !response.body) throw new Error("The image could not be read.");
  return { body: response.body, partial: response.status === 206 };
}

/** Reads the head, then on to the cap only while the format is undecided. */
async function readParts(
  open: (start: number, end: number) => Promise<ImagePart | null>,
): Promise<AnimatedImageFormat | null> {
  const head = await open(0, HEAD_BYTES);
  if (head === null) return null;
  // A server without ranges sends the whole file, so the first body is read on instead.
  const first = await readStream(
    head.body,
    new Uint8Array(),
    head.partial ? HEAD_BYTES : MAX_BYTES,
  );
  if (first.format !== undefined) return first.format;
  let bytes = first.bytes;
  if (head.partial && bytes.length === HEAD_BYTES) {
    const rest = await open(HEAD_BYTES, MAX_BYTES);
    // A full response here would start over at the first byte.
    if (rest === null || !rest.partial) {
      await rest?.body.cancel();
      return null;
    }
    const all = await readStream(rest.body, bytes, MAX_BYTES);
    if (all.format !== undefined) return all.format;
    bytes = all.bytes;
  }
  return bytes.length >= MAX_BYTES && gifDeclaresLoop(bytes) ? "GIF" : null;
}

async function readStream(
  body: ReadableStream<Uint8Array>,
  prefix: Uint8Array,
  limit: number,
): Promise<{ format: AnimatedImageFormat | null | undefined; bytes: Uint8Array }> {
  const buffer = new Uint8Array(limit);
  buffer.set(prefix);
  let length = prefix.length;
  const reader = body.getReader();
  while (length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, limit - length);
    buffer.set(chunk, length);
    length += chunk.length;
    const format = readAnimatedImageFormat(buffer.subarray(0, length));
    if (format !== undefined) {
      // Cancelling stops the transfer. A body that already ended or broke has nothing to stop.
      void reader.cancel().catch(() => undefined);
      return { format, bytes: buffer.subarray(0, length) };
    }
  }
  void reader.cancel().catch(() => undefined);
  return { format: undefined, bytes: buffer.subarray(0, length) };
}

/** Desktop's connect-src omits `data:`, so the text itself is cut and decoded. */
function readDataUrl(src: string): AnimatedImageFormat | null {
  const comma = src.indexOf(",");
  const [mimeType = "", ...parameters] = src.slice("data:".length, comma).split(";");
  if (comma < 0 || parameters.at(-1)?.trim().toLowerCase() !== "base64") return null;
  if (!mayBeAnimatedImage({ name: "", mimeType })) return null;
  let bytes = new Uint8Array();
  for (const limit of [HEAD_BYTES, MAX_BYTES]) {
    const text = src.slice(comma + 1, comma + 1 + Math.ceil(limit / 3) * 4);
    try {
      bytes = Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
    } catch {
      return null;
    }
    const format = readAnimatedImageFormat(bytes);
    if (format !== undefined) return format;
  }
  return bytes.length >= MAX_BYTES && gifDeclaresLoop(bytes) ? "GIF" : null;
}
