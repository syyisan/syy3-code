// @effect-diagnostics nodeBuiltinImport:off - Compares against the unkeyed digest an outsider could compute.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "@effect/vitest";

import { contentEtag, matchesConditionalHeaders, matchesIfNoneMatch } from "./httpConditional.ts";

describe("httpConditional", () => {
  it("names equal bytes the same without giving away their plain digest", () => {
    const etag = contentEtag("fp", "TOKEN=1234");
    expect(etag).toMatch(/^W\/"fp-[0-9a-f]{32}"$/);
    expect(contentEtag("fp", new TextEncoder().encode("TOKEN=1234"))).toBe(etag);
    expect(contentEtag("fp", "TOKEN=1235")).not.toBe(etag);
    expect(etag).not.toContain(NodeCrypto.hash("sha256", "TOKEN=1234", "hex").slice(0, 32));
  });

  it("compares tags weakly and keeps commas inside quotes", () => {
    expect(matchesIfNoneMatch('"other", W/"a,b"', '"a,b"')).toBe(true);
    expect(matchesIfNoneMatch('"x,a"', '"a"')).toBe(false);
    expect(matchesIfNoneMatch("a", '"a"')).toBe(false);
    expect(matchesIfNoneMatch("*", '"a"')).toBe(true);
    expect(matchesIfNoneMatch("*", undefined)).toBe(false);
    expect(matchesIfNoneMatch(undefined, '"a"')).toBe(false);
  });

  it("ignores the date once a tag was sent, and a date it cannot read", () => {
    const file = { etag: '"b"', lastModified: "Mon, 05 Jan 2026 00:00:00 GMT" };
    const since = "Tue, 06 Jan 2026 00:00:00 GMT";
    expect(matchesConditionalHeaders({ ...file, ifModifiedSince: since })).toBe(true);
    expect(matchesConditionalHeaders({ ...file, ifModifiedSince: since, ifNoneMatch: '"a"' })).toBe(
      false,
    );
    expect(matchesConditionalHeaders({ ...file, ifModifiedSince: "yesterday" })).toBe(false);
  });
});
