import { describe, expect, it, vi } from "vite-plus/test";

import { createLegacyTextEncodingDetector } from "./legacyTextEncoding.ts";

const guess = (hex: string) => {
  const detector = createLegacyTextEncodingDetector();
  const bytes = Buffer.from(hex, "hex");
  detector.push(bytes);
  const encoding = detector.encoding();
  return [encoding, new TextDecoder(encoding).decode(bytes)];
};

describe("createLegacyTextEncodingDetector", () => {
  it("reads common Korean words as Korean", () => {
    expect(guess("b9e8c1a4b9f8c8a3")).toEqual(["euc-kr", "배정번호"]);
    expect(guess("bec8b3e7c7cfbcbcbfe4")).toEqual(["euc-kr", "안녕하세요"]);
    expect(guess("b1a6c2fabdc0b4cfb4d9")).toEqual(["euc-kr", "괜찮습니다"]);
    expect(guess("bdb1bdc0b4cfb4d9")).toEqual(["euc-kr", "쉽습니다"]);
  });

  it("keeps Chinese whose bytes are all Hangul in CP949 as Chinese", () => {
    expect(guess("c4e3bac3")).toEqual(["gb18030", "你好"]);
    expect(guess("c4e3bac3c4e3bac3c4e3bac3")).toEqual(["gb18030", "你好你好你好"]);
  });

  it("builds its character sets once, not for every detector", () => {
    createLegacyTextEncodingDetector();
    using sets = vi.spyOn(globalThis, "Set");
    createLegacyTextEncodingDetector();
    expect(sets).not.toHaveBeenCalled();
  });
});
