export type AnimatedImageFormat = "GIF" | "APNG" | "WEBP" | "AVIF";

const CANDIDATE_MIME_TYPE = /^image\/(?:gif|png|apng|vnd\.mozilla\.apng|webp|avif)$/i;
const CANDIDATE_EXTENSION = /\.(?:gif|a?png|webp|avif)$/i;

/** Whether a file's name or MIME type leaves room for animation, so its bytes are worth reading. */
export function mayBeAnimatedImage(file: {
  readonly name: string;
  readonly mimeType?: string | undefined;
}): boolean {
  const mimeType = file.mimeType?.split(";", 1)[0]?.trim() ?? "";
  return CANDIDATE_MIME_TYPE.test(mimeType) || CANDIDATE_EXTENSION.test(file.name);
}

/** For an image whose bytes cannot be read: only these names say that it moves. */
export function animatedImageFormatFromName(name: string): AnimatedImageFormat | null {
  if (/\.gif$/i.test(name)) return "GIF";
  return /\.apng$/i.test(name) ? "APNG" : null;
}

/**
 * Reads the format of an animated image from the start of its file. `null` means a still image or
 * another format, `undefined` that the answer lies beyond `bytes`.
 */
export function readAnimatedImageFormat(bytes: Uint8Array): AnimatedImageFormat | null | undefined {
  if (startsWith(bytes, "GIF8")) return readGif(bytes);
  if (startsWith(bytes, "\x89PNG\r\n\x1a\n")) return readPng(bytes);
  if (startsWith(bytes, "RIFF") && startsWith(bytes, "WEBP", 8)) return readWebp(bytes);
  if (startsWith(bytes, "ftyp", 4)) return readAvif(bytes);
  return bytes.length < 12 ? undefined : null;
}

/**
 * Whether a GIF asks to loop ahead of its first frame. Still GIFs practically never do, so this
 * answers for a first frame too large to read past.
 */
export function gifDeclaresLoop(bytes: Uint8Array): boolean {
  if (!startsWith(bytes, "GIF8") || bytes.length < 13) return false;
  let offset = gifBlocksOffset(bytes);
  while (bytes[offset] === GIF_EXTENSION) {
    if (startsWith(bytes, "\xff\x0bNETSCAPE2.0", offset + 1)) return true;
    const next = skipGifSubBlocks(bytes, offset + 2);
    if (next === undefined) return false;
    offset = next;
  }
  return false;
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function startsWith(bytes: Uint8Array, signature: string, offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[offset + index] !== signature.charCodeAt(index)) return false;
  }
  return true;
}

const GIF_EXTENSION = 0x21;
const GIF_IMAGE = 0x2c;

const gifColorTableBytes = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 0x07) + 1) : 0);

const gifBlocksOffset = (bytes: Uint8Array) => 13 + gifColorTableBytes(bytes[10]!);

function skipGifSubBlocks(bytes: Uint8Array, start: number): number | undefined {
  let offset = start;
  while (offset < bytes.length) {
    const size = bytes[offset]!;
    offset += 1 + size;
    if (size === 0) return offset;
  }
  return undefined;
}

function readGif(bytes: Uint8Array): AnimatedImageFormat | null | undefined {
  if (bytes.length < 13) return undefined;
  let offset = gifBlocksOffset(bytes);
  let frames = 0;
  while (offset < bytes.length) {
    const block = bytes[offset];
    let subBlocks: number;
    if (block === GIF_IMAGE) {
      frames += 1;
      if (frames === 2) return "GIF";
      if (offset + 10 > bytes.length) return undefined;
      // The descriptor, its color table, then the LZW code size.
      subBlocks = offset + 10 + gifColorTableBytes(bytes[offset + 9]!) + 1;
    } else if (block === GIF_EXTENSION) {
      subBlocks = offset + 2;
    } else {
      return null;
    }
    const next = skipGifSubBlocks(bytes, subBlocks);
    if (next === undefined) return undefined;
    offset = next;
  }
  return undefined;
}

function readPng(bytes: Uint8Array): AnimatedImageFormat | null | undefined {
  const data = view(bytes);
  for (let offset = 8; offset + 8 <= bytes.length;) {
    // The animation chunk must come before the image data.
    if (startsWith(bytes, "IDAT", offset + 4) || startsWith(bytes, "IEND", offset + 4)) return null;
    if (startsWith(bytes, "acTL", offset + 4)) {
      if (offset + 12 > bytes.length) return undefined;
      return data.getUint32(offset + 8) > 1 ? "APNG" : null;
    }
    offset += 12 + data.getUint32(offset);
  }
  return undefined;
}

function readWebp(bytes: Uint8Array): AnimatedImageFormat | null | undefined {
  if (bytes.length < 21) return undefined;
  return startsWith(bytes, "VP8X", 12) && (bytes[20]! & 0x02) !== 0 ? "WEBP" : null;
}

function readAvif(bytes: Uint8Array): AnimatedImageFormat | null | undefined {
  const end = view(bytes).getUint32(0);
  // The major brand, a version, then the compatible brands.
  for (let offset = 8; offset + 4 <= Math.min(end, bytes.length); offset += 4) {
    if (offset !== 12 && startsWith(bytes, "avis", offset)) return "AVIF";
  }
  return end > bytes.length ? undefined : null;
}
