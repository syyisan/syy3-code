// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous keyed hash of bytes already in memory
import * as NodeCrypto from "node:crypto";

// Keyed per process, so an ETag seen in a log or by a proxy cannot confirm a guess at the content.
const ETAG_KEY = NodeCrypto.randomBytes(32);

/** Names exact bytes. Changes when the server restarts, which only costs one full response. */
export const contentEtag = (kind: string, content: string | Uint8Array): string =>
  `W/"${kind}-${NodeCrypto.createHmac("sha256", ETAG_KEY).update(content).digest("hex").slice(0, 32)}"`;

export function matchesIfNoneMatch(
  ifNoneMatch: string | undefined,
  etag: string | undefined,
): boolean {
  if (ifNoneMatch === undefined || etag === undefined) return false;
  const target = etag.replace(/^W\//i, "");
  if (ifNoneMatch.trim() === "*") return true;
  // An opaque tag may hold commas, so the header is not split on them.
  for (const [, tag] of ifNoneMatch.matchAll(/(?:^|,)[ \t]*(?:W\/)?("[^"]*")[ \t]*(?=,|$)/gi)) {
    if (tag === target) return true;
  }
  return false;
}

export function matchesConditionalHeaders(input: {
  readonly ifNoneMatch?: string | undefined;
  readonly ifModifiedSince?: string | undefined;
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}): boolean {
  // RFC 9110 §13.1.3: If-None-Match takes precedence over If-Modified-Since.
  if (input.ifNoneMatch !== undefined) {
    return matchesIfNoneMatch(input.ifNoneMatch, input.etag);
  }
  if (input.ifModifiedSince === undefined || input.lastModified === undefined) {
    return false;
  }
  const modifiedAt = Date.parse(input.lastModified);
  const since = Date.parse(input.ifModifiedSince);
  return Number.isFinite(modifiedAt) && Number.isFinite(since) && modifiedAt <= since;
}

export function weakFileEtag(size: bigint, mtimeMs: bigint | number, prefix = ""): string {
  const mtimeHex = (typeof mtimeMs === "bigint" ? mtimeMs : Math.trunc(mtimeMs)).toString(16);
  return `W/"${prefix}${size.toString(16)}-${mtimeHex}"`;
}
