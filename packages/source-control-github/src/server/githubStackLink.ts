import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import {
  decodePullRequestStacksJson,
  type GitHubPullRequestStack,
} from "./gitHubPullRequestJson.ts";
import { GitHubStackChangedError, GitHubStackResponseInvalidError } from "./githubStackActions.ts";

const isNotFound = Schema.is(GitHubRequestPolicy.GitHubApiNotFoundError);

const PullRequestRef = Schema.Struct({
  number: Schema.Int,
  state: Schema.String,
  draft: Schema.optional(Schema.Boolean),
  head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
  base: Schema.Struct({
    ref: Schema.String,
    repo: Schema.Struct({ default_branch: Schema.String }),
  }),
});
const decodePullRequest = Schema.decodeEffect(Schema.fromJsonString(PullRequestRef));
const decodePullRequests = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(PullRequestRef)));

// Well past any stack a person reviews; it only bounds the reads.
const MAX_LAYERS = 30;

/**
 * Stacks a pull request on the open ones its base branches name, for a merge of them all. So every
 * layer must be open, not a draft and in `allowed` before the first write, and comes back with the
 * head read then. Null when it cannot: no layer below, no stacks here, or a layer that is taken.
 */
export const linkGitHubPullRequestStack = Effect.fn("linkGitHubPullRequestStack")(function* <
  E,
  R,
>(input: {
  readonly repository: string;
  readonly host: string;
  readonly number: number;
  readonly expectedHeadSha: string;
  readonly allowed: ReadonlyArray<number>;
  readonly checkMergeMethod: (base: string) => Effect.Effect<unknown, E, R>;
}) {
  const api = yield* GitHubRest.GitHubRest;
  const [owner] = input.repository.split("/");
  const endpoint = `repos/${input.repository}`;
  const identity = { repository: input.repository, number: input.number, stackNumber: 0 };
  const invalid = (cause: unknown) => new GitHubStackResponseInvalidError({ ...identity, cause });
  const notStacked = (reason: string, details: object) =>
    Effect.logWarning("Did not link a GitHub pull request stack.", {
      repository: input.repository,
      number: input.number,
      reason,
      ...details,
    }).pipe(Effect.as(null));
  const rest = (path: string, body?: unknown) =>
    api.rest({
      host: input.host,
      operation: "linkPullRequestStack",
      path,
      ...(body === undefined ? {} : { method: "POST" as const, body, allowReserve: true }),
    });
  const stackOf = Effect.fnUntraced(function* (number: number) {
    const response = yield* rest(`${endpoint}/stacks?pull_request=${number}`);
    const decoded = decodePullRequestStacksJson(response.body);
    if (Result.isFailure(decoded)) return yield* invalid(decoded.failure);
    return decoded.success;
  });
  const stackFrom = Effect.fnUntraced(function* (body: string) {
    const decoded = decodePullRequestStacksJson(`[${body}]`);
    if (Result.isFailure(decoded) || decoded.success === null)
      return yield* invalid(Result.isFailure(decoded) ? decoded.failure : undefined);
    return decoded.success;
  });
  const heads = new Map<number, string>();
  const write = Effect.fnUntraced(function* (base: string, path: string, above: number[]) {
    yield* input.checkMergeMethod(base);
    const response = yield* rest(path, { pull_requests: above.toReversed() });
    const stack = yield* stackFrom(response.body);
    const end = stack.layers.findIndex((layer) => layer.number === input.number);
    const landing = stack.layers.slice(0, end + 1).filter((layer) => layer.state !== "merged");
    if (landing.length === 0 || landing.some((layer) => !heads.has(layer.number)))
      return yield* new GitHubStackChangedError({ ...identity, completed: 0 });
    return {
      ...stack,
      layers: stack.layers.map((layer) => {
        const headSha = heads.get(layer.number);
        return headSha === undefined ? layer : { ...layer, headSha };
      }),
    };
  });

  return yield* Effect.gen(function* () {
    const own = yield* stackOf(input.number);
    if (own !== null) return own;
    let current = yield* rest(`${endpoint}/pulls/${input.number}`).pipe(
      Effect.flatMap((response) => decodePullRequest(response.body).pipe(Effect.mapError(invalid))),
    );
    if (current.state !== "open" || current.draft || current.head.sha !== input.expectedHeadSha)
      return yield* notStacked("It is closed, a draft, or has a new head.", {});
    heads.set(input.number, current.head.sha);
    // Top first; reversed into the host's bottom-to-top order when sent.
    const above = [input.number];
    while (current.base.ref !== current.base.repo.default_branch) {
      const head = encodeURIComponent(`${owner}:${current.base.ref}`);
      const [below, other] = yield* rest(
        `${endpoint}/pulls?state=open&head=${head}&per_page=2`,
      ).pipe(
        Effect.flatMap((response) =>
          decodePullRequests(response.body).pipe(Effect.mapError(invalid)),
        ),
      );
      if (below === undefined) break;
      if (other !== undefined || !input.allowed.includes(below.number) || below.draft)
        return yield* notStacked("The layer below is ambiguous, a draft, or not the caller's.", {
          below: below.number,
        });
      const stack = yield* stackOf(below.number);
      if (stack !== null) {
        const top = stack.layers.at(-1);
        if (top?.number !== below.number)
          return yield* notStacked("The layer below already has another PR above it.", {
            below: below.number,
            above: top?.number,
          });
        for (const layer of stack.layers) {
          if (layer.state === "merged") continue;
          if (
            layer.state !== "open" ||
            layer.isDraft ||
            layer.headSha === undefined ||
            !input.allowed.includes(layer.number)
          )
            return yield* notStacked("The stack below holds a PR this merge must not land.", {
              stackNumber: stack.number,
              layer: layer.number,
            });
          heads.set(layer.number, layer.headSha);
        }
        return yield* write(stack.base, `${endpoint}/stacks/${stack.number}/add`, above);
      }
      // Stacking only the top of a longer chain would leave its bottom out of every merge.
      if (above.length === MAX_LAYERS || above.includes(below.number))
        return yield* notStacked("The chain below it is too long or loops.", {
          below: below.number,
        });
      above.push(below.number);
      heads.set(below.number, below.head.sha);
      current = below;
    }
    if (above.length < 2) return null;
    return yield* write(current.base.ref, `${endpoint}/stacks`, above);
  }).pipe(
    // Host replies carry only the API url; this is the page gh stack links to.
    Effect.map((stack) =>
      stack === null
        ? null
        : { ...stack, url: `https://${input.host}/${input.repository}/stack/${stack.number}` },
    ),
    // 404 means this host has no stacks.
    Effect.catchIf(isNotFound, () => Effect.succeed<GitHubPullRequestStack | null>(null)),
  );
});
