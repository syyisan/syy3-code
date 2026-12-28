import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitCafeApi from "./GitCafeApi.ts";
import * as GitCafeCredentials from "./GitCafeCredentials.ts";
import * as GitCafeIssueTracker from "./GitCafeIssueTracker.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fakeGitCafe(routes: Record<string, (query: URLSearchParams) => unknown>) {
  const sent: Array<URL> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    sent.push(url);
    const route = routes[url.pathname.slice("/api".length)];
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        route === undefined
          ? new Response("{}", { status: 403 })
          : new Response(encodeJson(route(url.searchParams))),
      ),
    );
  });
  const layer = GitCafeApi.layer.pipe(
    Layer.provide(GitCafeCredentials.layer),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(Layer.succeed(HostProcess.Environment, { CAFE_TOKEN: "env-token" })),
    Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
  );
  return { layer, sent };
}

const target = { cwd: "/repo", host: "git.cafe", scope: "acme/web" };
const timestamp = "2026-09-12T12:00:00Z";
const alice = {
  kind: "local",
  actorId: "act_one",
  handle: "alice",
  displayName: null,
  avatarUrl: null,
};
const issue = (number: number, labels: ReadonlyArray<string>) => ({
  number,
  title: `Issue ${number}`,
  description: null,
  stateType: "canceled",
  author: alice,
  createdAt: timestamp,
  updatedAt: timestamp,
  closedAt: timestamp,
  labels: labels.map((name) => ({ name, color: null })),
  assignees: [{ actor: alice }],
});
const list = {
  ...target,
  state: "all",
  involvement: "all",
  sort: "updated",
  limit: 50,
} as const;

describe("GitCafe issues", () => {
  it.effect("requires every label although GitCafe matches any of them", () => {
    const fake = fakeGitCafe({
      "/repos/acme/web/labels": () => ({
        items: ["bug", "web"].map((name) => ({ id: `id-${name}`, name, color: null })),
        next: null,
      }),
      "/repos/acme/web/issues/": () => ({
        items: [issue(1, ["Bug", "web"]), issue(2, ["bug"])],
        next: "more",
      }),
    });
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      const page = yield* tracker.listIssues({ ...list, labels: ["bug", "web"] });
      assert.deepStrictEqual(
        page.items.map(({ key, state }) => ({ key, state })),
        [{ key: "1", state: { category: "closed", name: "Canceled", closeReason: "canceled" } }],
      );
      assert.strictEqual(page.nextCursor, "more");
      assert.strictEqual(fake.sent.at(-1)?.searchParams.get("labels"), "id-bug");
      assert.deepStrictEqual(yield* tracker.listIssues({ ...list, labels: ["absent"] }), {
        items: [],
        nextCursor: null,
      });
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("reads every page of comments", () => {
    const comment = (id: string) => ({ id, author: alice, body: id, createdAt: timestamp });
    const fake = fakeGitCafe({
      "/repos/acme/web/issues/1": () => issue(1, []),
      "/repos/acme/web/issues/1/comments/": (query) =>
        query.get("after") === "second"
          ? { items: [comment("two")], next: null }
          : { items: [comment("one")], next: "second" },
    });
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      const detail = yield* tracker.getIssue({ ...target, key: "1" });
      assert.deepStrictEqual(
        detail.comments.map(({ id }) => id),
        ["one", "two"],
      );
      assert.isUndefined(detail.commentsUnavailable);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("shows an issue whose comments the token may not read", () => {
    const fake = fakeGitCafe({ "/repos/acme/web/issues/1": () => issue(1, []) });
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      const detail = yield* tracker.getIssue({ ...target, key: "1" });
      assert.strictEqual(detail.title, "Issue 1");
      assert.isTrue(detail.commentsUnavailable);
    }).pipe(Effect.provide(fake.layer));
  });

  it.effect("sends nothing to another host, path or key", () => {
    const fake = fakeGitCafe({});
    return Effect.gen(function* () {
      const tracker = yield* GitCafeIssueTracker.make;
      for (const input of [
        { ...target, host: "git.cafe.evil.test", key: "1" },
        { ...target, scope: "acme/web/../../auth", key: "1" },
        { ...target, key: "../labels" },
      ]) {
        yield* Effect.flip(tracker.getIssue(input));
      }
      assert.deepStrictEqual(fake.sent, []);
    }).pipe(Effect.provide(fake.layer));
  });
});
