import { hashMessage } from "gt-i18n/internal";
import { describe, expect, it } from "vite-plus/test";

const hash = (message: Parameters<typeof hashMessage>[0], options = {}) =>
  hashMessage(message, { $format: "ICU", ...options });

// The patched gt-i18n caches hashes; a cache key that flattens objects to "[object Object]"
// made messages differing only inside a tag share one hash and show another sentence's text.
describe("patched gt-i18n hashMessage", () => {
  it("tells apart tagged messages that differ only inside the tag", () => {
    const withTag = (inner: string) => ["Open ", { t: "code", c: [inner] }, " now"];
    expect(hash(withTag("alpha") as never)).not.toBe(hash(withTag("beta") as never));
  });

  it("keeps hashing the same string to the same value, split by its options", () => {
    expect(hash("Save")).toBe(hash("Save"));
    expect(hash("Save", { $context: "verb" })).not.toBe(hash("Save"));
    expect(hash("Save", { $maxChars: 10 })).not.toBe(hash("Save"));
  });
});
