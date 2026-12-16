// @effect-diagnostics nodeBuiltinImport:off - Signs test lists with Node's Ed25519.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import type { DeprecatedRelease } from "@t3tools/shared/deprecationList";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as DeprecationList from "./deprecationList.ts";

const FEED_URL = "https://updates.example.com/";
const ENTRY: DeprecatedRelease = {
  version: "1.1.101",
  severity: "critical",
  reason: "起動時にスレッドの履歴が消えることがある。",
  fixedIn: "1.1.102",
  deprecatedAt: "2026-12-01",
};

const listJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: "syy3code-deprecations",
    schemaVersion: 1,
    deprecated: [ENTRY],
    ...overrides,
  });

const keyPair = () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    sign: (text: string) =>
      `${NodeCrypto.sign(null, Buffer.from(text), privateKey).toString("base64")}\n`,
  };
};
const trusted = keyPair();

const signed = (text: string) => ({
  "deprecations.json": text,
  "deprecations.json.sig": trusted.sign(text),
});

/** Reads the list from a feed holding the files `read` returns; an absent file answers 404. */
function readFeed(read: (name: string) => string | Response | undefined, requests: string[] = []) {
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const name = new URL(request.url).pathname.slice(1);
      requests.push(name);
      const file = read(name);
      return HttpClientResponse.fromWeb(
        request,
        file instanceof Response
          ? file
          : new Response(file ?? "Not Found", { status: file === undefined ? 404 : 200 }),
      );
    }),
  );
  return DeprecationList.makeSource({ feedUrl: FEED_URL, publicKeys: [trusted.publicKey] }).pipe(
    Effect.flatMap((source) => source.fetch),
    Effect.provideService(HttpClient.HttpClient, client),
  );
}

const files = (entries: Record<string, string>) => (name: string) => entries[name];
const failureReason = (entries: Record<string, string>) =>
  readFeed(files(entries)).pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("DeprecationListSource", () => {
  it.effect("reads final and rc deprecations signed by an embedded key", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* readFeed(files(signed(listJson()))), [ENTRY]);
      const candidate = { ...ENTRY, version: "1.1.102-rc.2", fixedIn: "1.1.102-rc.3" };
      const both = listJson({ deprecatedReleaseCandidates: [candidate] });
      assert.deepEqual(yield* readFeed(files(signed(both))), [ENTRY, candidate]);
    }),
  );

  it.effect("tells a feed without a list apart from an empty one", () =>
    Effect.gen(function* () {
      assert.isNull(yield* readFeed(files({})));
      assert.deepEqual(yield* readFeed(files(signed(listJson({ deprecated: [] })))), []);
    }),
  );

  it.effect.each([
    {
      name: "a tampered list",
      entries: {
        "deprecations.json": listJson({ deprecated: [] }),
        "deprecations.json.sig": trusted.sign(listJson()),
      },
    },
    {
      name: "another key's signature",
      entries: {
        "deprecations.json": listJson(),
        "deprecations.json.sig": keyPair().sign(listJson()),
      },
    },
    { name: "no signature file", entries: { "deprecations.json": listJson() } },
  ])("refuses $name", ({ entries }) =>
    Effect.gen(function* () {
      assert.equal(yield* failureReason(entries), "signature");
    }),
  );

  it.effect.each([
    { name: "another kind", text: listJson({ kind: "syy3code-feed" }) },
    { name: "no kind", text: listJson({ kind: undefined }) },
    { name: "a newer format", text: listJson({ schemaVersion: 2 }) },
    { name: "broken JSON", text: "{ not json" },
    {
      name: "an unknown severity",
      text: listJson({ deprecated: [{ ...ENTRY, severity: "info" }] }),
    },
    {
      name: "a release candidate in the final release list",
      text: listJson({ deprecated: [{ ...ENTRY, version: "1.1.101-rc.1" }] }),
    },
    // latest.yml carries a valid signature of the same key.
    { name: "latest.yml", text: "version: 1.1.101\npath: syy3code-1.1.101-x64.exe\n" },
  ])("ignores a signed file with $name", ({ text }) =>
    Effect.gen(function* () {
      assert.equal(yield* failureReason(signed(text)), "invalid");
    }),
  );

  it.effect("refuses an oversized list, a web page and a refused request", () =>
    Effect.gen(function* () {
      const oversized = listJson({ padding: "x".repeat(64 * 1024) });
      assert.equal(yield* failureReason(signed(oversized)), "too-large");
      assert.equal(
        yield* failureReason({ "deprecations.json": "<!DOCTYPE html><title>Blocked</title>" }),
        "html",
      );
      const blocked = yield* readFeed(() => new Response("blocked", { status: 403 })).pipe(
        Effect.flip,
      );
      assert.equal(blocked.reason, "status");
      assert.equal(blocked.status, 403);
    }),
  );

  it.effect("follows the redirect GitHub answers a release asset download with", () =>
    Effect.gen(function* () {
      const entries = signed(listJson());
      const requests: string[] = [];
      const list = yield* readFeed((name) => {
        const stored = /^stored\/(.+)$/.exec(name)?.[1];
        if (stored !== undefined) return entries[stored as keyof typeof entries];
        return new Response(null, {
          status: 302,
          headers: { location: `https://objects.example.com/stored/${name}?token=1` },
        });
      }, requests);
      assert.deepEqual(list, [ENTRY]);
      assert.deepEqual(requests, [
        "deprecations.json",
        "stored/deprecations.json",
        "deprecations.json.sig",
        "stored/deprecations.json.sig",
      ]);
    }),
  );

  it.effect("reads both files once more when a publish replaced them in between", () =>
    Effect.gen(function* () {
      const previous = listJson({ deprecated: [] });
      let signatureReads = 0;
      const requests: string[] = [];
      const releases = yield* readFeed((name) => {
        if (name === "deprecations.json") return listJson();
        signatureReads += 1;
        return trusted.sign(signatureReads === 1 ? previous : listJson());
      }, requests);
      assert.deepEqual(releases, [ENTRY]);
      assert.lengthOf(requests, 4);

      requests.length = 0;
      yield* readFeed(
        files({
          "deprecations.json": listJson(),
          "deprecations.json.sig": trusted.sign(previous),
        }),
        requests,
      ).pipe(Effect.flip);
      assert.lengthOf(requests, 4);
    }),
  );
});

describe("resolveRunningDeprecation", () => {
  const resolve = (releases: ReadonlyArray<DeprecatedRelease>, version: string) =>
    DeprecationList.resolveRunningDeprecation(releases, version);

  it("matches exactly the running version, with or without a v", () => {
    const expected = { severity: "critical", reason: ENTRY.reason, fixedIn: "1.1.102" } as const;
    assert.deepEqual(resolve([ENTRY], "1.1.101"), expected);
    assert.deepEqual(resolve([ENTRY], "v1.1.101"), expected);
    assert.isUndefined(resolve([ENTRY], "1.1.100"));
    assert.isUndefined(resolve([ENTRY], "1.1.1010"));
  });

  it("does not judge release candidates or nightly builds", () => {
    assert.isUndefined(resolve([ENTRY], "1.1.101-rc.1"));
    assert.isUndefined(resolve([ENTRY], "1.1.101-nightly.20261201.1"));
  });

  it.each([
    { name: "older than the running version", releases: [{ ...ENTRY, fixedIn: "1.1.100" }] },
    { name: "the running version", releases: [{ ...ENTRY, fixedIn: "1.1.101" }] },
    {
      name: "itself deprecated",
      releases: [ENTRY, { version: "1.1.102", severity: "warning" as const, reason: "遅い。" }],
    },
  ])("names no fix that is $name", ({ releases }) => {
    assert.deepEqual(resolve(releases, "1.1.101"), {
      severity: "critical",
      reason: ENTRY.reason,
    });
  });
});
