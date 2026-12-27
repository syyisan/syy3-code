import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as McpServerIcons from "./McpServerIcons.ts";
import { iconDataUrl } from "./McpServerIcons.ts";

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const PIXEL_URL = `data:image/png;base64,${PIXEL.toString("base64")}`;
const ORIGIN = "https://mcp.example.com";

/** An ICO with one entry per image, padded to `size` bytes. */
const ico = (images: ReadonlyArray<Buffer>, size = 0) => {
  const directory = Buffer.alloc(6 + images.length * 16);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach((image, index) => {
    directory.writeUInt32LE(image.length, 6 + index * 16 + 8);
    directory.writeUInt32LE(offset, 6 + index * 16 + 12);
    offset += image.length;
  });
  const file = Buffer.concat([directory, ...images]);
  return Buffer.concat([file, Buffer.alloc(Math.max(0, size - file.length))]);
};
const image = (bytes: Uint8Array<ArrayBuffer> | Buffer, type = "image/png") =>
  new Response(new Uint8Array(bytes), { headers: { "content-type": type } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

interface Asked {
  readonly url: string;
  readonly headers: ReadonlyArray<string>;
  readonly redirect: string | undefined;
}

/** The icons over scripted answers, with every request that left. */
const harness = Effect.fnUntraced(function* (
  answer: (url: string) => Response | Promise<Response>,
) {
  const asked: Array<Asked> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    asked.push({ url, headers: [...headers.keys()], redirect: init?.redirect });
    return answer(url);
  };
  const services = yield* Layer.build(
    McpServerIcons.layer.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)),
    ),
  );
  const { iconFor } = Context.get(services, McpServerIcons.McpServerIcons);
  return { iconFor, asked, urls: () => asked.map(({ url }) => url) };
});

it.effect("asks only for the favicon at the server's origin, with nothing of its address", () =>
  Effect.gen(function* () {
    const { iconFor, asked } = yield* harness(() => image(PIXEL));
    assert.strictEqual(
      yield* iconFor("https://mcp.example.com:8443/team-key/mcp?api_key=secret#part"),
      PIXEL_URL,
    );
    assert.deepStrictEqual(asked, [
      { url: "https://mcp.example.com:8443/favicon.ico", headers: [], redirect: "manual" },
    ]);
  }).pipe(Effect.scoped),
);

it.effect("contacts a server on this machine, but no address T3 wouldn't send a sign-in to", () =>
  Effect.gen(function* () {
    const { iconFor, urls } = yield* harness(() => image(PIXEL));
    for (const url of [
      "http://127.0.0.1:3000/mcp",
      "http://localhost:3001/mcp",
      // Its own configured address, so one on the local network is contacted too.
      "https://192.168.1.20/mcp",
    ]) {
      assert.strictEqual(yield* iconFor(url), PIXEL_URL);
    }
    for (const url of [
      "http://192.168.1.20/mcp",
      "http://169.254.169.254/mcp",
      "http://mcp.example.com/mcp",
      "https://user:secret@mcp.example.com/mcp",
      "file:///etc/passwd",
      "${ORIGIN}/mcp",
    ]) {
      assert.isUndefined(yield* iconFor(url));
    }
    assert.deepStrictEqual(urls(), [
      "http://127.0.0.1:3000/favicon.ico",
      "http://localhost:3001/favicon.ico",
      "https://192.168.1.20/favicon.ico",
    ]);
  }).pipe(Effect.scoped),
);

it.effect("follows a redirect within the origin, at most twice", () =>
  Effect.gen(function* () {
    const { iconFor, urls } = yield* harness((url) =>
      url.endsWith("/favicon.ico")
        ? redirect("/static/a.png")
        : url.endsWith("/a.png")
          ? redirect(`${ORIGIN}/static/b.png`)
          : image(PIXEL),
    );
    assert.strictEqual(yield* iconFor(`${ORIGIN}/mcp`), PIXEL_URL);
    assert.deepStrictEqual(urls(), [
      `${ORIGIN}/favicon.ico`,
      `${ORIGIN}/static/a.png`,
      `${ORIGIN}/static/b.png`,
    ]);
    const looping = yield* harness(() => redirect("/favicon.ico"));
    assert.isUndefined(yield* looping.iconFor(`${ORIGIN}/mcp`));
    assert.strictEqual(looping.asked.length, 3);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "https://cdn.example.net/icon.png",
  "https://example.com/favicon.ico",
  "http://mcp.example.com/favicon.ico",
  "https://mcp.example.com:8443/favicon.ico",
  "http://127.0.0.1/admin",
  "http://169.254.169.254/latest/meta-data",
  "//10.0.0.1/icon.png",
  "file:///etc/passwd",
  "data:image/png;base64,AAAA",
])("never follows a redirect to %s", (location) =>
  Effect.gen(function* () {
    const { iconFor, urls } = yield* harness(() => redirect(location));
    assert.isUndefined(yield* iconFor(`${ORIGIN}/mcp`));
    assert.deepStrictEqual(urls(), [`${ORIGIN}/favicon.ico`]);
  }).pipe(Effect.scoped),
);

it.effect("shows none for a page, an error, a mislabeled file or an endless body", () =>
  Effect.gen(function* () {
    let sent = 0;
    const endless = () =>
      new Response(
        new ReadableStream({
          pull: (controller) => {
            sent += 1;
            controller.enqueue(new Uint8Array(64 * 1024));
          },
        }),
        { headers: { "content-type": "image/png" } },
      );
    for (const answer of [
      () => image(Buffer.from("<html></html>"), "text/html"),
      () => image(Buffer.from("<html></html>"), "image/png"),
      () => image(PIXEL, "text/html"),
      () => image(Buffer.alloc(0)),
      () => new Response(new Uint8Array(PIXEL), { status: 404 }),
      () => Promise.reject(new Error("refused")),
      endless,
    ]) {
      const { iconFor } = yield* harness(answer);
      assert.isUndefined(yield* iconFor(`${ORIGIN}/mcp`));
    }
    // One megabyte, and what was already on its way.
    assert.isAtMost(sent, 32);
  }).pipe(Effect.scoped),
);

it("reads the type from the bytes, and keeps an icon small", () => {
  assert.strictEqual(iconDataUrl(PIXEL, "image/svg+xml"), PIXEL_URL);
  const small = ico([PIXEL]);
  assert.strictEqual(
    iconDataUrl(small, "image/png"),
    `data:image/x-icon;base64,${small.toString("base64")}`,
  );
  const wide = Buffer.from(PIXEL);
  wide.writeUInt32BE(30_000, 16);
  assert.isUndefined(iconDataUrl(wide, "image/png"));
  assert.isUndefined(iconDataUrl(Buffer.concat([PIXEL, Buffer.alloc(24 * 1024)]), "image/png"));

  const bitmap = Buffer.alloc(100 * 1024, 1);
  assert.strictEqual(iconDataUrl(ico([bitmap, wide, PIXEL]), "image/x-icon"), PIXEL_URL);
  assert.isUndefined(iconDataUrl(ico([bitmap]), "image/x-icon"));
  // A directory that points outside the file.
  const broken = ico([PIXEL], 30 * 1024);
  broken.writeUInt32LE(0xffff_fff0, 18);
  assert.isUndefined(iconDataUrl(broken, "image/x-icon"));
});

it("passes an SVG only as an image, under its own type", () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const url = iconDataUrl(svg, "image/svg+xml");
  assert.strictEqual(url, `data:image/svg+xml;base64,${svg.toString("base64")}`);
  assert.isUndefined(iconDataUrl(svg, "image/png"));
  assert.isUndefined(iconDataUrl(Buffer.from("<html></html>"), "image/svg+xml"));
});

it.effect("asks once for everyone, and again only after a while", () =>
  Effect.gen(function* () {
    let found = false;
    const { iconFor, asked } = yield* harness(() =>
      found ? image(PIXEL) : new Response(null, { status: 404 }),
    );
    const both = [`${ORIGIN}/mcp`, `${ORIGIN}/other?key=2`];
    yield* Effect.forEach(both, iconFor, { concurrency: "unbounded" });
    yield* iconFor(both[0]!);
    assert.strictEqual(asked.length, 1);

    found = true;
    yield* TestClock.adjust("9 minutes");
    assert.isUndefined(yield* iconFor(both[0]!));
    yield* TestClock.adjust("2 minutes");
    assert.strictEqual(yield* iconFor(both[0]!), PIXEL_URL);
    assert.strictEqual(asked.length, 2);
    yield* TestClock.adjust("5 hours");
    yield* iconFor(both[1]!);
    assert.strictEqual(asked.length, 2);
    yield* TestClock.adjust("2 hours");
    yield* iconFor(both[1]!);
    assert.strictEqual(asked.length, 3);
  }).pipe(Effect.scoped),
);

it.effect("gives up on a server that never answers, though its first caller left", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const { iconFor, asked } = yield* harness(() => {
      Deferred.doneUnsafe(started, Effect.void);
      return new Promise<never>(() => undefined);
    });
    const first = yield* iconFor(`${ORIGIN}/mcp`).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(first);
    const second = yield* iconFor(`${ORIGIN}/mcp`).pipe(Effect.forkChild);
    yield* TestClock.adjust("4 seconds");
    assert.isUndefined(yield* Fiber.join(second));
    assert.isUndefined(yield* iconFor(`${ORIGIN}/mcp`));
    assert.strictEqual(asked.length, 1);
  }).pipe(Effect.scoped),
);
