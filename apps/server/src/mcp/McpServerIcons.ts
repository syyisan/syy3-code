/**
 * MCP server icons for Settings → Tools and a transcript's tool rows, sent as data URLs so clients
 * load no arbitrary hosts. T3 asks only for `/favicon.ico`, at the origin a server is configured
 * at and then at its registrable domain, with none of the server's headers, its sign-in, or the
 * rest of its URL, which can hold a key.
 */
import { isPublicFaviconHost } from "@t3tools/shared/hostClassification";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { readImageDimensions } from "@t3tools/shared/imageDimensions";
import { extractPng } from "@t3tools/shared/png";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { parse } from "tldts";

import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Kept small: every icon travels to each client. */
const MAX_ICON_BYTES = 24 * 1024;
const MAX_ICO_DOWNLOAD_BYTES = 1024 * 1024;
/** A small file can unpack to a huge picture in the browser. */
const MAX_ICON_PIXELS = 1024;
const MAX_REDIRECTS = 2;
const LOOKUP_TIMEOUT = "4 seconds";
const LOOKUP_CONCURRENCY = 4;
const FOUND_TTL_MS = 6 * 60 * 60_000;
const MISSING_TTL_MS = 10 * 60_000;

/**
 * The server's own origin, port included, then its registrable domain on the default port:
 * `mcp.example.com` falls back to `example.com`. A shared suffix such as `co.uk` or `vercel.app`
 * is nobody's domain, and an internal name or an IP address has none.
 */
export function faviconOrigins(url: URL): ReadonlyArray<string> {
  const { domain, isIcann, isPrivate } = parse(url.hostname, { allowPrivateDomains: true });
  if (domain === null || !(isIcann || isPrivate) || !isPublicFaviconHost(url.hostname)) {
    return [url.origin];
  }
  const fallback = `${url.protocol}//${domain}`;
  return fallback === url.origin ? [url.origin] : [url.origin, fallback];
}

const isIco = (bytes: Uint8Array) =>
  bytes.length >= 22 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0;

const fits = (bytes: Uint8Array, limit: number) => {
  const dimensions = readImageDimensions(bytes);
  return dimensions !== null && dimensions.width <= limit && dimensions.height <= limit;
};

// An ICO can bundle large raw bitmaps alongside a small, independently usable PNG.
function embeddedIconPng(bytes: Uint8Array) {
  if (!isIco(bytes)) return undefined;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = data.getUint16(4, true);
  const directoryEnd = 6 + count * 16;
  if (count > 256 || directoryEnd > bytes.length) return undefined;
  for (let entry = 6; entry < directoryEnd; entry += 16) {
    const size = data.getUint32(entry + 8, true);
    const offset = data.getUint32(entry + 12, true);
    if (size > MAX_ICON_BYTES || offset < directoryEnd || offset + size > bytes.length) continue;
    if (bytes[offset] !== 0x89) continue;
    const png = extractPng(bytes.subarray(offset, offset + size));
    if (png?.length === size && fits(png, 256)) return png;
  }
  return undefined;
}

/**
 * The image as a data URL, its type read from the bytes: a server can label anything an image.
 * Clients show it with `<img>`, where an SVG runs no script and loads nothing.
 */
export function iconDataUrl(bytes: Uint8Array, contentType: string): string | undefined {
  const dataUrl = (mime: string, data: Uint8Array) => `data:${mime};base64,${Base64.encode(data)}`;
  if (bytes.byteLength > MAX_ICON_BYTES) {
    const png = embeddedIconPng(bytes);
    return png && dataUrl("image/png", png);
  }
  const raster = imageMimeTypeFromBytes(bytes);
  if (raster !== null) return fits(bytes, MAX_ICON_PIXELS) ? dataUrl(raster, bytes) : undefined;
  if (isIco(bytes)) return dataUrl("image/x-icon", bytes);
  return contentType === "image/svg+xml" && /<svg[\s>]/i.test(new TextDecoder().decode(bytes))
    ? dataUrl(contentType, bytes)
    : undefined;
}

/** Reads at most `limit` bytes; undefined past it. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>, limit: number) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        if (size <= limit) chunks.push(chunk);
        return size <= limit;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (size > limit) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    );
  });

interface Lookup {
  readonly icon: Deferred.Deferred<string | undefined>;
  /** Unset while the lookup runs. */
  expiresAt?: number;
}

export class McpServerIcons extends Context.Service<
  McpServerIcons,
  {
    /** A data URL for the server at this address, or undefined when T3 finds none. */
    readonly iconFor: (url: string) => Effect.Effect<string | undefined>;
  }
>()("t3/mcp/McpServerIcons") {}

const make = Effect.gen(function* () {
  const http = yield* HttpClient.HttpClient;
  const layerScope = yield* Effect.scope;
  const permits = yield* Semaphore.make(LOOKUP_CONCURRENCY);
  const lookups = new Map<string, Lookup>();

  const favicon = Effect.fn("McpServerIcons.favicon")(function* (origin: string) {
    let url = new URL("/favicon.ico", origin);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const response = yield* http.execute(HttpClientRequest.get(url)).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        // Span attributes would record configured addresses.
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );
      // A response not read for its icon is cancelled, so its connection doesn't stay open.
      const discard = readCapped(response.stream, 0).pipe(Effect.ignore);
      const { location } = response.headers;
      if (response.status >= 300 && response.status < 400 && location !== undefined) {
        yield* discard;
        const next = URL.canParse(location, url.href) ? new URL(location, url.href) : undefined;
        // Another site's name can resolve to a private address, so no redirect leaves the origin.
        if (next?.origin !== origin) return undefined;
        url = next;
        continue;
      }
      const type = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      const untyped = type === "" || type === "application/octet-stream";
      if (response.status !== 200 || !(type.startsWith("image/") || untyped)) {
        yield* discard;
        return undefined;
      }
      const bytes = yield* readCapped(response.stream, MAX_ICO_DOWNLOAD_BYTES);
      return bytes && iconDataUrl(bytes, type);
    }
    return undefined;
  });

  const lookUp = Effect.fn("McpServerIcons.lookUp")(function* (destination: URL) {
    for (const origin of faviconOrigins(destination)) {
      const icon = yield* favicon(origin).pipe(Effect.orElseSucceed(() => undefined));
      if (icon !== undefined) return icon;
    }
    return undefined;
  });

  /**
   * Anyone who may read the environment can ask, so callers share one lookup per origin and what
   * it found, a miss included, and one that leaves doesn't stop it.
   */
  const iconFor = Effect.fn("McpServerIcons.iconFor")(function* (url: string) {
    // Only addresses T3 would contact for the server itself.
    const destination = parseCredentialDestination(url);
    if (destination === undefined) return undefined;
    const { origin } = destination;
    const now = yield* Clock.currentTimeMillis;
    for (const [key, lookup] of lookups) {
      if (lookup.expiresAt !== undefined && lookup.expiresAt <= now) lookups.delete(key);
    }
    const known = lookups.get(origin);
    if (known !== undefined) return yield* Deferred.await(known.icon);
    const lookup: Lookup = { icon: Deferred.makeUnsafe<string | undefined>() };
    lookups.set(origin, lookup);
    yield* lookUp(destination).pipe(
      // Both places and body reads included, so a server that stalls gets no icon.
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.catchCause(() => Effect.undefined),
      permits.withPermits(1),
      Effect.flatMap((icon) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((at) => {
            lookup.expiresAt = at + (icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS);
            return Deferred.succeed(lookup.icon, icon);
          }),
        ),
      ),
      Effect.forkIn(layerScope),
    );
    return yield* Deferred.await(lookup.icon);
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make);
