import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { SourceControlProviderKind } from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { driver } from "./driver.ts";
import { withGitPrefixes } from "./gitPatchPrefixes.ts";

const BASE = "https://acme.test/bitbucket";
const REPOSITORY = { cwd: "/repo", host: "acme.test", repository: "WEB/shop" };
const SHOP = "/rest/api/latest/projects/WEB/repos/shop";

interface Sent {
  readonly method: string;
  /** The path and query below the server URL. */
  readonly path: string;
  readonly origin: string;
  readonly authorization: string | undefined;
  readonly body: Record<string, unknown> | null;
}
type Reply = { readonly status?: number; readonly body?: unknown; readonly headers?: HeadersInit };

const withDriver = <A, E>(
  reply: (request: Sent) => Reply,
  use: (driver: SourceControlDriverInstance, sent: ReadonlyArray<Sent>) => Effect.Effect<A, E>,
) => {
  const sent: Array<Sent> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      expect(
        Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit))?.redirect,
      ).toBe("manual");
      const url = new URL(request.url);
      const entry: Sent = {
        method: request.method,
        origin: url.origin,
        path: `${url.pathname.replace(/^\/bitbucket/u, "")}${url.search}`,
        authorization: request.headers.authorization,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      };
      sent.push(entry);
      const { status = 200, body, headers } = reply(entry);
      return HttpClientResponse.fromWeb(
        request,
        new Response(body === undefined ? null : JSON.stringify(body), {
          status,
          headers: { "x-ausername": "mo", ...headers },
        }),
      );
    }),
  );
  return driver.make.pipe(
    Effect.flatMap((instance) => use(instance, sent)),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        TestSourceControlHost.layer({
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sourceControlHosts: {
              "bitbucket-data-center": { serverUrl: `${BASE}/`, accessToken: "secret" },
            },
          },
        }),
        SourceControlRateLimit.layer,
        FeatureFlags.layerTest(),
        Digest.layerWebCrypto,
        NodeServices.layer,
        Layer.succeed(HttpClient.HttpClient, http),
      ).pipe(Layer.orDie),
    ),
  );
};

const user = (name: string) => ({ name, slug: name, displayName: name });
const shop = {
  id: 1,
  slug: "shop",
  name: "shop",
  project: { key: "WEB" },
  links: { clone: [{ name: "ssh", href: "ssh://git@ssh.acme.test:7999/web/shop.git" }] },
};
const pullRequest = (fields: Record<string, unknown> = {}) => ({
  id: 7,
  version: 3,
  title: "Checkout",
  state: "OPEN",
  draft: false,
  createdDate: 1,
  updatedDate: 2,
  fromRef: { id: "refs/heads/f", displayId: "f", latestCommit: "a".repeat(40), repository: shop },
  toRef: {
    id: "refs/heads/main",
    displayId: "main",
    latestCommit: "b".repeat(40),
    repository: shop,
  },
  author: { user: user("ada") },
  reviewers: [{ user: user("grace"), status: "APPROVED", approved: true }],
  links: { self: [{ href: `${BASE}/projects/WEB/repos/shop/pull-requests/7` }] },
  ...fields,
});
const problem = (exceptionName: string, fields: Record<string, unknown> = {}) => ({
  errors: [
    { message: "Refused.", exceptionName: `com.atlassian.bitbucket.${exceptionName}`, ...fields },
  ],
});

describe("Bitbucket Data Center driver", () => {
  it.effect("never sends the token past the configured server", () =>
    withDriver(
      () => ({ status: 302, headers: { location: "https://login.elsewhere.test/rest/api" } }),
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        const error = yield* Effect.flip(
          pullRequests!.getChangeRequest({ ...REPOSITORY, number: 7 }),
        );
        expect(error.detail).toContain("redirected");
        expect(sent.map(({ origin }) => origin)).toEqual(["https://acme.test"]);
        expect(sent[0]?.authorization).toBe("Bearer secret");

        // A project on another server is refused before anything is sent.
        const other = yield* Effect.flip(
          pullRequests!.comment({
            ...REPOSITORY,
            host: "bitbucket.other.test",
            number: 7,
            body: "x",
          }),
        );
        expect(other.reason).toBe("unauthenticated");
        expect(sent).toHaveLength(1);
      }),
    ),
  );

  it.effect("uses numeric paging on the configured REST endpoint", () =>
    withDriver(
      ({ path }) =>
        path.includes("start=0")
          ? {
              body: {
                values: [],
                isLastPage: false,
                nextPageStart: 10,
                next: "https://elsewhere.test",
              },
            }
          : { body: { values: [], isLastPage: true } },
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        yield* pullRequests!.getChangeRequestActivity({ ...REPOSITORY, number: 7 });
        const pages = sent.filter(({ path }) => path.includes("/activities?"));
        expect(pages).toHaveLength(2);
        expect(
          pages.every(
            ({ origin, authorization }) =>
              origin === "https://acme.test" && authorization === "Bearer secret",
          ),
        ).toBe(true);
        expect(pages.map(({ path }) => new URL(path, BASE).searchParams.get("start"))).toEqual([
          "0",
          "10",
        ]);
      }),
    ),
  );

  it.effect("keys HTTP and SSH remotes by the web address and leaves other hosts alone", () =>
    withDriver(
      () => ({ body: { values: [shop], isLastPage: true } }),
      Effect.fnUntraced(function* ({ sourceControl, discovery }) {
        assert(discovery.type === "api");
        const identityOf = (remoteUrl: string) =>
          sourceControl.refineRepositoryIdentity!({
            identity: {
              canonicalKey: "as/written",
              locator: { source: "git-remote", remoteName: "origin", remoteUrl },
              rootPath: "/repo",
              provider: SourceControlProviderKind.make("unknown"),
            },
            resolveContext: ({ cwd, context }) =>
              discovery.refineUnknownRemote!({ cwd, context }).pipe(
                Effect.orDie,
                Effect.map((provider) => (provider ? { ...context, provider } : context)),
              ),
          });
        for (const remote of [
          "https://acme.test/bitbucket/scm/web/shop.git",
          "ssh://git@ssh.acme.test:7999/web/shop.git",
          "git@ssh.acme.test:web/shop.git",
          "ssh://git@acme.test:7999/web/shop.git",
        ]) {
          expect(yield* identityOf(remote), remote).toMatchObject({
            provider: "bitbucket-data-center",
            canonicalKey: "acme.test/web/shop",
            displayName: "WEB/shop",
            webUrl: `${BASE}/projects/WEB/repos/shop`,
          });
        }
        for (const remote of [
          "https://acme.test/scm/web/shop.git",
          "http://acme.test/bitbucket/scm/web/shop.git",
          "https://acme.test/Bitbucket/scm/web/shop.git",
          "https://bitbucket.org/bitbucket/scm/web/shop.git",
          "ssh://git@ssh.acme.test:22/web/shop.git",
          "ssh://git@acme.test:2222/web/shop.git",
          "git@git.other.test:web/shop.git",
        ]) {
          expect((yield* identityOf(remote)).canonicalKey, remote).toBe("as/written");
        }
      }),
    ),
  );

  it.effect("keeps every reviewer when it edits the title", () =>
    withDriver(
      () => ({ body: pullRequest() }),
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        yield* pullRequests!.updateChangeRequest!({ ...REPOSITORY, number: 7, title: "New" });
        // Bitbucket removes the reviewers an update leaves out.
        expect(sent.at(-1)?.body).toEqual({
          version: 3,
          title: "New",
          reviewers: [{ user: { name: "grace" } }],
        });
      }),
    ),
  );

  it.effect(
    "requires the displayed version for merge and decline and never retries a conflict",
    () =>
      Effect.gen(function* () {
        for (const action of ["merge", "close"] as const) {
          yield* withDriver(
            ({ method }) =>
              method === "GET"
                ? { body: pullRequest() }
                : { status: 409, body: problem("pull.PullRequestOutOfDateException") },
            Effect.fnUntraced(function* ({ pullRequests }, sent) {
              const input = { ...REPOSITORY, number: 7, action };
              for (const expected of [{}, { expectedProviderVersion: 2 }]) {
                const error = yield* Effect.flip(
                  pullRequests!.runAction({ ...input, ...expected }),
                );
                expect(error.detail).toContain("Refresh this pull request");
              }
              expect(sent.every(({ method }) => method === "GET")).toBe(true);
              yield* Effect.flip(pullRequests!.runAction({ ...input, expectedProviderVersion: 3 }));
              const writes = sent.filter(({ method }) => method === "POST");
              expect(writes).toHaveLength(1);
              expect(writes[0]?.path).toMatch(action === "merge" ? /\/merge$/u : /\/decline$/u);
              expect(writes[0]?.body).toEqual({ version: 3 });
            }),
          );
        }
      }),
  );

  it.effect("rejects a response that echoes the credential", () =>
    withDriver(
      () => ({
        status: 403,
        body: problem("AuthorisationException", { message: "Bearer secret" }),
      }),
      Effect.fnUntraced(function* ({ pullRequests }) {
        const error = yield* Effect.flip(
          pullRequests!.comment({ ...REPOSITORY, number: 7, body: "x" }),
        );
        expect(JSON.stringify(error)).not.toContain("Bearer secret");
        expect(error.detail).toContain("response containing the HTTP access token");
      }),
    ),
  );

  it.effect("reads an unchanged pull request again with two requests", () =>
    withDriver(
      ({ path }) => {
        if (path.startsWith(`${SHOP}/pull-requests/7?`)) return { body: pullRequest() };
        if (path.includes("/diff-stats-summary/"))
          return { body: { filesChanged: 1, totalInsertions: 2, totalDeletions: 3 } };
        if (path.endsWith("/merge")) return { body: { conflicted: false, outcome: "CLEAN" } };
        if (path.endsWith("/settings/auto-merge")) return { status: 404 };
        if (path.includes("/settings/")) return { body: {} };
        return { body: { values: [], isLastPage: true } };
      },
      Effect.fnUntraced(function* ({ pullRequests }, sent) {
        const read = pullRequests!.getChangeRequest({ ...REPOSITORY, number: 7 });
        expect(yield* read).toMatchObject({
          additions: 2,
          deletions: 3,
          mergeability: "mergeable",
        });
        const first = sent.length;
        yield* read;
        expect(sent.length - first).toBe(2);
      }),
    ),
  );

  it.effect("tells a refused token, a missing permission and merge vetoes apart", () =>
    Effect.gen(function* () {
      const comment = (reply: Reply) =>
        withDriver(
          () => reply,
          ({ pullRequests }) =>
            Effect.flip(pullRequests!.comment({ ...REPOSITORY, number: 7, body: "x" })),
        );
      // Bitbucket answers 401 to both.
      const expired = problem("AuthenticationRequiredException");
      expect((yield* comment({ status: 401, body: expired })).reason).toBe("unauthenticated");
      const denied = problem("AuthorisationException");
      expect((yield* comment({ status: 401, body: denied })).reason).toBe("forbidden");
      const vetoes = [{ detailedMessage: "Needs 1 approval." }, { summaryMessage: "Open tasks" }];
      const vetoed = problem("pull.PullRequestMergeVetoedException", { vetoes });
      expect((yield* comment({ status: 409, body: vetoed })).detail).toBe(
        "Needs 1 approval. Open tasks",
      );
      const limited = yield* comment({ status: 429, headers: { "retry-after": "30" } });
      expect(limited).toMatchObject({ reason: "rate-limited", retryAt: 30_000 });
    }),
  );
});

it("rewrites Bitbucket's patch prefixes in headers only", () => {
  const patch = [
    "diff --git src://a.md dst://b.md",
    "--- src://a.md",
    "+++ dst://b.md",
    "@@ -1,2 +1 @@",
    " kept",
    "--- src://quoted in a removed line",
    'diff --git "src://\\303\\244" "dst://\\303\\244"',
  ].join("\n");
  expect(withGitPrefixes(patch).split("\n")).toEqual([
    "diff --git a/a.md b/b.md",
    "--- a/a.md",
    "+++ b/b.md",
    "@@ -1,2 +1 @@",
    " kept",
    "--- src://quoted in a removed line",
    'diff --git "a/\\303\\244" "b/\\303\\244"',
  ]);
});
