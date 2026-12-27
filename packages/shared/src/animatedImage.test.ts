import { describe, expect, it } from "vite-plus/test";

import {
  animatedImageFormatFromName,
  gifDeclaresLoop,
  mayBeAnimatedImage,
  readAnimatedImageFormat,
} from "./animatedImage.ts";

const bytes = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === "string" ? Array.from(part, (char) => char.charCodeAt(0)) : part,
    ),
  );
const u32 = (value: number) => [
  value >>> 24,
  (value >>> 16) & 255,
  (value >>> 8) & 255,
  value & 255,
];

const gifHeader = bytes("GIF89a", [1, 0, 1, 0, 0x80, 0, 0], [0, 0, 0, 255, 255, 255]);
const loop = bytes([0x21, 0xff, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0]);
const frame = bytes(
  [0x21, 0xf9, 4, 0, 10, 0, 0, 0],
  [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80],
  // A local color table and image data that both hold the image separator's byte.
  [0x2c, 0x2c, 0x2c, 0x2c, 0x2c, 0x2c],
  [2, 2, 0x2c, 0x01, 0],
);
const gif = (...blocks: ReadonlyArray<Uint8Array>) =>
  bytes(...[gifHeader, ...blocks].map((part) => [...part]), [0x3b]);

const chunk = (type: string, data: ReadonlyArray<number>) =>
  bytes(u32(data.length), type, data, u32(0));
const png = (...chunks: ReadonlyArray<Uint8Array>) =>
  bytes([0x89], "PNG\r\n\x1a\n", ...chunks.map((part) => [...part]));
const header = chunk("IHDR", [...u32(1), ...u32(1), 8, 6, 0, 0, 0]);
const pixels = chunk("IDAT", [1, 2, 3]);

const webp = (type: string, flags: number) =>
  bytes("RIFF", u32(0), "WEBP", type, [10, 0, 0, 0], [flags], new Array<number>(9).fill(0));
const ftyp = (major: string, ...compatible: ReadonlyArray<string>) =>
  bytes(u32(16 + compatible.length * 4), "ftyp", major, u32(0), ...compatible);

describe("readAnimatedImageFormat", () => {
  it.each([
    ["GIF with two frames", gif(frame, frame), "GIF"],
    ["GIF with one frame", gif(loop, frame), null],
    ["GIF with a broken block", bytes([...gifHeader], [0x99, 1, 2]), null],
    ["APNG", png(header, chunk("acTL", [...u32(2), ...u32(0)]), pixels), "APNG"],
    ["APNG of one frame", png(header, chunk("acTL", [...u32(1), ...u32(0)]), pixels), null],
    ["PNG", png(header, chunk("tEXt", [97, 99, 84, 76]), pixels), null],
    ["animated WebP", webp("VP8X", 0x12), "WEBP"],
    ["extended still WebP", webp("VP8X", 0x10), null],
    ["simple WebP", webp("VP8 ", 0x02), null],
    ["AVIF sequence", ftyp("avis", "avif", "mif1"), "AVIF"],
    ["AVIF sequence by a compatible brand", ftyp("avif", "mif1", "avis"), "AVIF"],
    ["still AVIF", ftyp("avif", "mif1"), null],
    ["JPEG", bytes([0xff, 0xd8, 0xff, 0xe0], new Array<number>(20).fill(0)), null],
  ])("reads %s", (_name, file, expected) => {
    expect(readAnimatedImageFormat(file)).toBe(expected);
  });

  it.each([
    ["GIF", gif(loop, frame, frame), "GIF"],
    ["APNG", png(header, chunk("acTL", [...u32(2), ...u32(0)])), "APNG"],
    ["PNG", png(header, pixels), null],
    ["WebP", webp("VP8X", 0x02), "WEBP"],
    ["AVIF", ftyp("avif", "mif1", "avis"), "AVIF"],
  ])("answers every cut of a %s with its format or not at all", (_name, file, expected) => {
    for (let length = 0; length < file.length; length += 1) {
      expect([expected, undefined]).toContain(readAnimatedImageFormat(file.subarray(0, length)));
    }
    expect(readAnimatedImageFormat(file.subarray(0, 11))).toBeUndefined();
  });
});

it("finds a GIF's loop request ahead of its first frame", () => {
  const cut = gif(loop, frame).subarray(0, gifHeader.length + loop.length + 12);
  expect(gifDeclaresLoop(cut)).toBe(true);
  expect(gifDeclaresLoop(gif(frame, frame))).toBe(false);
  expect(gifDeclaresLoop(gifHeader.subarray(0, 8))).toBe(false);
});

it("selects the files worth reading and the names that need no reading", () => {
  expect(mayBeAnimatedImage({ name: "a.WEBP" })).toBe(true);
  expect(mayBeAnimatedImage({ name: "pasted", mimeType: "image/png; q=1" })).toBe(true);
  expect(mayBeAnimatedImage({ name: "photo.jpg", mimeType: "image/jpeg" })).toBe(false);
  expect(animatedImageFormatFromName("cat.gif")).toBe("GIF");
  expect(animatedImageFormatFromName("cat.apng")).toBe("APNG");
  expect(animatedImageFormatFromName("cat.webp")).toBeNull();
});
