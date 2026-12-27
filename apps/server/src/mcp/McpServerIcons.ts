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
import * as Exit from "effect/Exit";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
/** How long a caller waits, its turn included. The lookup goes on, for whoever asks next. */
const CALLER_WAIT = "8 seconds";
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

/** Where an ICO's directory says each image is; undefined for another kind of file. */
function icoImages(bytes: Uint8Array) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 6 || data.getUint16(0, true) !== 0 || data.getUint16(2, true) !== 1) {
    return undefined;
  }
  const count = data.getUint16(4, true);
  const directoryEnd = 6 + count * 16;
  if (count > 256 || directoryEnd > bytes.length) return [];
  return Array.from({ length: count }, (_, index) => {
    const size = data.getUint32(6 + index * 16 + 8, true);
    const offset = data.getUint32(6 + index * 16 + 12, true);
    return {
      size,
      offset,
      inside: size > 0 && offset >= directoryEnd && offset + size <= bytes.length,
    };
  });
}

const fits = (bytes: Uint8Array, limit: number) => {
  const dimensions = readImageDimensions(bytes);
  return dimensions !== null && dimensions.width <= limit && dimensions.height <= limit;
};

// An ICO can bundle large raw bitmaps alongside a small, independently usable PNG.
function embeddedIconPng(bytes: Uint8Array) {
  for (const { size, offset, inside } of icoImages(bytes) ?? []) {
    if (!inside || size > MAX_ICON_BYTES || bytes[offset] !== 0x89) continue;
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
  const images = icoImages(bytes);
  if (images !== undefined) {
    return images.length > 0 && images.every(({ inside }) => inside)
      ? dataUrl("image/x-icon", bytes)
      : undefined;
  }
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

  // Uninterruptible until it runs, or a caller that leaves could keep a lookup nobody started.
  const startLookup = Effect.fnUntraced(function* (destination: URL) {
    const lookup: Lookup = { icon: Deferred.makeUnsafe<string | undefined>() };
    lookups.set(destination.origin, lookup);
    const fiber = yield* lookUp(destination).pipe(
      // Both places and body reads included, so a server that stalls gets no icon.
      Effect.timeout(LOOKUP_TIMEOUT),
      Effect.orElseSucceed(() => undefined),
      Effect.catchDefect(() => Effect.undefined),
      Effect.tap((icon) =>
        Effect.map(Clock.currentTimeMillis, (at) => {
          lookup.expiresAt = at + (icon === undefined ? MISSING_TTL_MS : FOUND_TTL_MS);
        }),
      ),
      permits.withPermits(1),
      Effect.forkIn(layerScope),
    );
    // Also called for a lookup that ends before it began, as when the server shuts down.
    fiber.addObserver((exit) => {
      if (Exit.isFailure(exit)) lookups.delete(destination.origin);
      Deferred.doneUnsafe(
        lookup.icon,
        Effect.succeed(Exit.isSuccess(exit) ? exit.value : undefined),
      );
    });
    return lookup;
  }, Effect.uninterruptible);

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
    const lookup = lookups.get(origin) ?? (yield* startLookup(destination));
    return yield* Deferred.await(lookup.icon).pipe(
      Effect.timeoutOption(CALLER_WAIT),
      Effect.map(Option.getOrUndefined),
    );
  });

  return McpServerIcons.of({ iconFor });
});

export const layer = Layer.effect(McpServerIcons, make);
