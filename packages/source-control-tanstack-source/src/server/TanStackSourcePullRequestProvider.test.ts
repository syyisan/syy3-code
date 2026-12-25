import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Redacted from "effect/Redacted";

import * as TanStackSourceApi from "./TanStackSourceApi.ts";
import * as Credentials from "./TanStackSourceCredentials.ts";
import * as TanStackSourcePullRequestProvider from "./TanStackSourcePullRequestProvider.ts";

const HOST = "source.tanstack.com";

/**
 * Shaped like `GET /pulls/{n}` of a private pull request: its head is `owner:branch` in the
 * companion repository, and Source has stored no file or line counts for it.
 */
const PRIVATE_PULL = {
  number: 42,
  title: "Fix the thing",
  state: "open",
  visibility: "private",
  draft: false,
  author: "bob",
  head: "acme:fix/thing",
  createdAt: 1_000,
  body: null,
  base: "main",
  headRepo: "acme/web.private",
  headSha: "c".repeat(40),
  baseSha: "b".repeat(40),
  mergeCommitSha: null,
  mergedAt: null,
  mergedBy: null,
  mergeable: null,
  changedFiles: null,
  changedLines: null,
};

const CLOSED_PULL = { ...PRIVATE_PULL, number: 43, state: "closed" };
const MERGED_PULL = {
  ...PRIVATE_PULL,
  number: 44,
  state: "merged",
  mergeCommitSha: "d".repeat(40),
  mergedAt: 2_000,
  mergedBy: "alice",
};

const FILES = {
  baseSha: "b".repeat(40),
  headSha: "c".repeat(40),
  mergeBaseSha: "b".repeat(40),
  available: true,
  truncated: false,
  files: [
    { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
    { path: "b.ts", status: "added", additions: 4, deletions: 0 },
  ],
};

const RESPONSES: Record<string, unknown> = {
  "/repos/acme/web/pulls/42": PRIVATE_PULL,
  "/repos/acme/web/pulls/42/files": FILES,
  "/repos/acme/web/pulls/42/checks": { checks: [], upToDate: null, mayMerge: true },
  "/repos/acme/web/pulls/42/stack": { members: [] },
  [`/repos/acme/web/check-runs?sha=${"c".repeat(40)}`]: [],
  "/repos/acme/web/ci/runs?pull=42&limit=30": { items: [], next: null },
  "/repos/acme/web/issues/42": {
    timeline: [
      { id: 1, comment: "Looks good", author: "alice", at: 2_000 },
      { event: "head_updated", actor: "bob", at: 3_000 },
    ],
    next: null,
  },
  "/repos/acme/web/pulls/42/comments": [],
  "/repos/acme/web/pulls/42/commits": {
    baseSha: null,
    headSha: null,
    mergeBaseSha: null,
    available: true,
    commits: [],
  },
  "/repos/acme/web/pulls?state=closed": { items: [MERGED_PULL, CLOSED_PULL], next: null },
  "/repos/acme/web/pulls/43": CLOSED_PULL,
  "/repos/acme/web/pulls/44": MERGED_PULL,
  "/user": { username: "alice" },
};

const api = TanStackSourceApi.TanStackSourceApi.of({
  request: (input) =>
    input.path in RESPONSES
      ? Effect.succeed(JSON.stringify(RESPONSES[input.path]))
      : Effect.die(`unexpected ${input.path}`),
  response: () => Effect.die("unexpected response read"),
});

const provider = TanStackSourcePullRequestProvider.make.pipe(
  Effect.provide(Digest.layerWebCrypto),
  Effect.provideService(TanStackSourceApi.TanStackSourceApi, api),
  Effect.provideService(
    Credentials.TanStackSourceCredentials,
    Credentials.TanStackSourceCredentials.of({
      get: (host) =>
        Effect.succeed({ host, token: Redacted.make("token"), source: "src" as const }),
      invalidate: () => Effect.void,
    }),
  ),
  Effect.provideService(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unexpected http request")),
  ),
);

describe("TanStackSourcePullRequestProvider.getChangeRequest", () => {
  // A client without this host's definition percent-encodes the owner's `@`; stored links
  // keep the web's own spelling, and older ones name the companion that holds the branch.
  it.effect.each(["acme/web", "@acme/web", "%40acme/web", "acme/web.private"])(
    "reads a private pull request of %s",
    (repository) =>
      Effect.gen(function* () {
        const detail = yield* (yield* provider).getChangeRequest({
          host: HOST,
          repository,
          number: 42,
          cwd: "/repo",
        });
        assert.strictEqual(detail.url, `https://${HOST}/@acme/web/pull/42`);
        assert.strictEqual(detail.visibility, "private");
        assert.strictEqual(detail.headBranch, "fix/thing");
        assert.strictEqual(detail.headRepositoryNameWithOwner, "acme/web.private");
        // Source stores no counts for it, so they come from its files.
        assert.deepStrictEqual(
          [detail.changedFiles, detail.additions, detail.deletions],
          [2, 7, 1],
        );
      }),
  );
});

describe("TanStackSourcePullRequestProvider.listChangeRequests", () => {
  it.effect("lists closed pull requests without the merged ones", () =>
    Effect.gen(function* () {
      const listed = yield* (yield* provider).listChangeRequests({
        host: HOST,
        repository: "acme/web",
        cwd: "/repo",
        state: "closed",
        involvement: "all",
        viewer: "alice",
        limit: 10,
      });
      assert.deepStrictEqual(
        listed.items.map((item) => [item.number, item.state]),
        [[43, "closed"]],
      );
    }),
  );
});

describe("TanStackSourcePullRequestProvider.getChangeRequestActivity", () => {
  it.effect("reads the comments of a timeline that also holds events", () =>
    Effect.gen(function* () {
      const activity = yield* (yield* provider).getChangeRequestActivity({
        host: HOST,
        repository: "acme/web",
        number: 42,
        cwd: "/repo",
      });
      assert.deepStrictEqual(
        activity.comments.map((comment) => comment.body),
        ["Looks good"],
      );
    }),
  );
});

it.effect("asks who is signed in again after the account changes", () =>
  Effect.gen(function* () {
    let token = "alice";
    let reads = 0;
    const { getViewer } = yield* TanStackSourcePullRequestProvider.make.pipe(
      Effect.provide(Digest.layerWebCrypto),
      Effect.provideService(
        TanStackSourceApi.TanStackSourceApi,
        TanStackSourceApi.TanStackSourceApi.of({
          request: () =>
            Effect.sync(() => {
              reads++;
              return JSON.stringify({ username: token });
            }),
          response: () => Effect.die("unexpected response read"),
        }),
      ),
      Effect.provideService(
        Credentials.TanStackSourceCredentials,
        Credentials.TanStackSourceCredentials.of({
          get: (host) =>
            Effect.sync(() => ({ host, token: Redacted.make(token), source: "src" as const })),
          invalidate: () => Effect.void,
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http request")),
      ),
    );
    const viewer = getViewer({ cwd: "/repo", host: HOST });
    assert.strictEqual(yield* viewer, "alice");
    assert.strictEqual(yield* viewer, "alice");
    assert.strictEqual(reads, 1);
    token = "bob";
    assert.strictEqual(yield* viewer, "bob");
  }),
);

it.effect("removes the other labels when one is already off", () =>
  Effect.gen(function* () {
    const pullPath = "/repos/acme/web/pulls/42";
    const labelsPath = "/repos/acme/web/issues/42/labels";
    const labels = new Set(["bug", "help wanted"]);
    const { setLabels } = yield* TanStackSourcePullRequestProvider.make.pipe(
      Effect.provide(Digest.layerWebCrypto),
      Effect.provideService(
        TanStackSourceApi.TanStackSourceApi,
        TanStackSourceApi.TanStackSourceApi.of({
          request: (input): Effect.Effect<string, TanStackSourceApi.TanStackSourceApiError> => {
            if (input.path === pullPath)
              return Effect.succeed(JSON.stringify({ ...PRIVATE_PULL, labels: [...labels] }));
            const label = decodeURIComponent(input.path.slice(labelsPath.length + 1));
            return input.method === "DELETE" && labels.delete(label)
              ? Effect.succeed("")
              : Effect.fail(
                  new TanStackSourceApi.TanStackSourceApiError({
                    host: HOST,
                    operation: input.operation,
                    status: 404,
                    reason: "not-found",
                    detail: "Not found",
                  }),
                );
          },
          response: () => Effect.die("unexpected response read"),
        }),
      ),
      Effect.provideService(
        Credentials.TanStackSourceCredentials,
        Credentials.TanStackSourceCredentials.of({
          get: (host) =>
            Effect.succeed({ host, token: Redacted.make("token"), source: "src" as const }),
          invalidate: () => Effect.void,
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http request")),
      ),
    );
    yield* setLabels!({
      cwd: "/repo",
      host: HOST,
      repository: "acme/web",
      number: 42,
      labels: ["stale", "bug", "help wanted"],
      applied: false,
    });
    assert.deepStrictEqual([...labels], []);
  }),
);
