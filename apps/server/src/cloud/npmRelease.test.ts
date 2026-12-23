import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as NpmRelease from "./npmRelease.ts";

const feed = "https://github.com/syyisan/syy3-code/releases/download/update-feed";
const manifest = (version: string) => `version: ${version}\nfiles:\n  - url: installer.exe\n`;

const makeService = (respond: (url: string) => Response) => {
  const urls: string[] = [];
  const http = HttpClient.make((request) => {
    urls.push(request.url);
    return Effect.succeed(HttpClientResponse.fromWeb(request, respond(request.url)));
  });
  return NpmRelease.make().pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    // A Linux server throughout: its own platform must not pick the manifest.
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map((service) => ({ service, urls })),
  );
};

it.effect.each(["latest", "nightly"])("reads %s from the update feed and caches it", (spec) =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService(() => new Response(manifest("1.2.0-rc.1")));
    expect(yield* service.get({ spec })).toEqual({ version: "1.2.0-rc.1" });
    expect(yield* service.get({ spec })).toEqual({ version: "1.2.0-rc.1" });
    expect(urls).toEqual([`${feed}/${spec}.yml`]);
    yield* TestClock.adjust("1 minute");
    yield* service.get({ spec });
    expect(urls).toHaveLength(2);
  }),
);

it.effect("answers each desktop platform from its own manifests", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService(
      (url) => new Response(manifest(url.endsWith("-linux.yml") ? "1.2.0-rc.4" : "1.2.0-rc.3")),
    );
    const linux = { desktopPlatform: "linux" } as const;
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.2.0-rc.3" });
    expect(yield* service.get({ spec: "latest", ...linux })).toEqual({ version: "1.2.0-rc.4" });
    expect(urls).toEqual([`${feed}/latest.yml`, `${feed}/latest-linux.yml`]);
    expect(yield* service.get({ spec: "1.2.0-rc.4", ...linux })).toEqual({ version: "1.2.0-rc.4" });
    expect(yield* service.get({ spec: "1.2.0-rc.4" })).toBeNull();
    // Linux matched its cached manifest; only Windows went on to ask the other track.
    expect(urls.slice(2)).toEqual([`${feed}/nightly.yml`]);
  }),
);

it.effect("treats a track the feed has not published as unpublished", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService(() => new Response("Not Found", { status: 404 }));
    expect(yield* service.get({ spec: "latest" })).toBeNull();
  }),
);

it.effect("knows an exact version only while a track announces it", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService((url) =>
      url.endsWith("/nightly.yml")
        ? new Response(manifest("1.2.0"))
        : new Response("Not Found", { status: 404 }),
    );
    expect(yield* service.get({ spec: "1.2.0" })).toEqual({ version: "1.2.0" });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    expect(yield* service.get({ spec: "nightly" })).toEqual({ version: "1.2.0" });
    expect(urls).toEqual([`${feed}/latest.yml`, `${feed}/nightly.yml`]);
  }),
);

it.effect("finds an exact version on one track while the other cannot be read", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService((url) =>
      url.endsWith("/nightly.yml")
        ? new Response(manifest("1.2.0"))
        : new Response("unavailable", { status: 503 }),
    );
    expect(yield* service.get({ spec: "1.2.0" })).toEqual({ version: "1.2.0" });
    // Unmatched with a track unread: unknown, not unpublished.
    const unknown = yield* service.get({ spec: "9.9.9" }).pipe(Effect.result);
    expect(Result.isFailure(unknown)).toBe(true);
  }),
);

it.effect("answers a match without waiting for a stalled track", () =>
  Effect.gen(function* () {
    // The test clock never reaches the request timeout, so waiting for latest would hang.
    const { service } = yield* makeService((url) =>
      url.endsWith("/nightly.yml")
        ? new Response(manifest("1.2.0"))
        : new Response(new ReadableStream()),
    );
    expect(yield* service.get({ spec: "1.2.0" })).toEqual({ version: "1.2.0" });
  }),
);

it.effect.each([
  () => new Response("sensitive", { status: 500 }),
  () => new Response("not a manifest"),
  () => new Response("version: nope\n"),
  () => new Response('version: "1.2.3\n'),
  () => new Response("version: 1.2.3 garbage\n"),
])("reports an unavailable lookup rather than an unpublished release: %#", (respond) =>
  Effect.gen(function* () {
    const { service } = yield* makeService(respond);
    const found = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) {
      expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
      expect(found.failure.message).not.toContain("sensitive");
    }
  }),
);

it.effect("retries a failed lookup instead of caching the failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const { service } = yield* makeService(() => {
      calls += 1;
      return calls === 1
        ? new Response("unavailable", { status: 503 })
        : new Response(manifest("1.2.0"));
    });
    const first = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(first)).toBe(true);
    expect(yield* service.get({ spec: "latest" })).toEqual({ version: "1.2.0" });
    expect(calls).toBe(2);
  }),
);

it.effect("asks each track once when an exact lookup cannot be answered", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService(
      () => new Response("unavailable", { status: 503 }),
    );
    const found = yield* service.get({ spec: "1.2.0" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    expect(urls).toHaveLength(2);
  }),
);

it.effect("gives up on a feed that stalls", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService(() => new Response(new ReadableStream()));
    const found = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(found))).toBe(true);
  }),
);

it.effect.each(["--registry=https://example.com", "../other", "other-package@latest", "*", ""])(
  "rejects invalid release specs before any request: %s",
  (spec) =>
    Effect.gen(function* () {
      const { service, urls } = yield* makeService(() => new Response(manifest("1.2.0")));
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
      expect(urls).toEqual([]);
    }),
);
