import { describe, expect, it } from "vite-plus/test";

import { imageMimeType, imageMimeTypeFromBytes, isSvgAttachment } from "./image.ts";

describe("isSvgAttachment", () => {
  it("recognizes SVG previews without promoting them to provider images", () => {
    for (const mimeType of [
      "image/svg+xml",
      "IMAGE/SVG+XML; charset=utf-8",
      "",
      "application/octet-stream",
    ]) {
      const attachment = { name: "diagram.SVG", mimeType };
      expect(isSvgAttachment(attachment)).toBe(true);
      expect(imageMimeType(attachment)).toBeNull();
    }
    expect(isSvgAttachment({ name: "diagram.svg", mimeType: "application/pdf" })).toBe(false);
    expect(isSvgAttachment({ name: "photo.png", mimeType: "image/png" })).toBe(false);
  });
});

describe("imageMimeType", () => {
  it("infers JPEG for a .jfif photo with missing or generic metadata", () => {
    expect(imageMimeType({ name: "photo.JFIF", mimeType: "" })).toBe("image/jpeg");
    expect(imageMimeType({ name: "photo.jfif", mimeType: "application/octet-stream" })).toBe(
      "image/jpeg",
    );
  });
});

describe("imageMimeTypeFromBytes", () => {
  it("names the type the leading bytes declare", () => {
    expect(
      imageMimeTypeFromBytes(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
    ).toBe("image/png");
    expect(imageMimeTypeFromBytes(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(imageMimeTypeFromBytes(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(imageMimeTypeFromBytes(new TextEncoder().encode("RIFF\0\0\0\0WEBP"))).toBe("image/webp");
    expect(imageMimeTypeFromBytes(new TextEncoder().encode("RIFF\0\0\0\0WAVE"))).toBeNull();
    expect(imageMimeTypeFromBytes(new TextEncoder().encode("<svg"))).toBeNull();
  });

  it("reads the legacy image/jpg label as JPEG", () => {
    expect(imageMimeType({ name: "photo", mimeType: "image/jpg" })).toBe("image/jpeg");
  });
});
