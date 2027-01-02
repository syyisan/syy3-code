import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestSummary,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type OrchestrationProjectShell,
  type ThreadPullRequestLink,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as GitManager from "../git/GitManager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly checkedOutBranch?: string | null;
  readonly branchPullRequest?: GitManager.GitBranchPullRequest;
  readonly matchesCheckout?: boolean;
  readonly thread?: PullRequestTestThread | null;
  readonly project?: OrchestrationProjectShell | null;
  readonly readFailure?: PullRequestService.PullRequestError;
  readonly readState?: PullRequestSummary["state"];
  readonly readChecksState?: PullRequestSummary["checksState"];
  /** Holds only the first project lookup, so a later call can finish first. */
  readonly holdProject?: {
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  /** Holds every summary read until this many reads are in flight at once. */
  readonly holdReadsUntil?: number;
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread === undefined ? makeThread([]) : options.thread;
  const project = options.project === undefined ? makeProject() : options.project;
  let addressedLookups = 0;
  const { holdReadsUntil } = options;
  let reads = 0;
  const readsArrived = yield* Deferred.make<void>();
  const dependencies = Layer.mergeAll(
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.succeed(id === thread?.id ? v2PullRequestThread(thread) : null),
      dispatch: (command) =>
        Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeed(Option.fromNullishOr(project)),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      addressedProject: () =>
        Effect.suspend(() =>
          (++addressedLookups > 1 || options.holdProject === undefined
            ? Effect.void
            : Deferred.succeed(options.holdProject.reached, undefined).pipe(
                Effect.andThen(Deferred.await(options.holdProject.release)),
              )
          ).pipe(Effect.as(project ?? undefined)),
        ),
      summary: Effect.fnUntraced(function* (input) {
        reads += 1;
        if (holdReadsUntil !== undefined) {
          if (reads >= holdReadsUntil) yield* Deferred.succeed(readsArrived, undefined);
          else yield* Deferred.await(readsArrived);
        }
        if (options.readFailure !== undefined) return yield* options.readFailure;
        return {
          ...input,
          provider: SourceControlProviderKind.make("github"),
          title: "Pull request",
          url: `https://github.com/${input.repository}/pull/${input.number}`,
          state: options.readState ?? "open",
          ...(options.readChecksState !== undefined && { checksState: options.readChecksState }),
          headBranch: "feature",
          baseBranch: "main",
          updatedAt: "2026-08-20T00:00:00.000Z",
        };
      }),
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      readCurrentBranch: () =>
        Effect.succeed(
          options.checkedOutBranch === undefined
            ? (thread?.branch ?? null)
            : options.checkedOutBranch,
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest: () => Effect.succeed(options.branchPullRequest ?? null),
      checkedOutPullRequest: () => Effect.succeed(options.matchesCheckout ?? false),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    reads: () => reads,
    addressedLookups: () => addressedLookups,
    setWatching: (watching: boolean, target: PullRequestTarget) =>
      service.setWatching({ threadId: THREAD_ID, target, watching }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("refuses watch and unwatch of a saved PR after the checkout changes branches", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([]),
          branch: "feature",
          worktreePath: "/worktree",
          branchPullRequest: {
            projectId: PROJECT_ID,
            repository: "t3tools/t3code",
            number: 9,
            url: "https://github.com/t3tools/t3code/pull/9",
          },
        },
        checkedOutBranch: "other",
      });
      for (const watching of [true, false]) {
        const error = yield* harness.setWatching(watching, {}).pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestBranchHasNoneError");
      }
      expect(yield* Ref.get(harness.commands)).toEqual([]);
      yield* harness.setWatching(true, { number: 9 });
      expect(yield* Ref.get(harness.commands)).toHaveLength(1);
    }),
  );

  const reference = {
    projectId: PROJECT_ID,
    repository: "t3tools/t3code",
    number: 9,
    url: "https://github.com/t3tools/t3code/pull/9",
  };
  const branchThread = {
    ...makeThread([]),
    branch: "feature",
    worktreePath: "/worktree",
    branchPullRequest: reference,
  };

  it.effect("confirms a fork checkout or an upstream PR with the branch lookup", () =>
    Effect.gen(function* () {
      for (const { branch, repository } of [
        { branch: "t3code/pr-9/feature", repository: reference.repository },
        { branch: "feature", repository: "upstream/project" },
      ]) {
        const url = `https://github.com/${repository}/pull/9`;
        const discovered: GitManager.GitBranchPullRequest = {
          number: 9,
          url,
          repositoryKey: `github.com/${repository}`,
          state: "open",
          title: "Feature",
          baseRef: "main",
          headRef: "feature",
          updatedAt: null,
        };
        const thread = {
          ...branchThread,
          branch,
          branchPullRequest: { ...reference, repository, url },
        };
        const harness = yield* makeHarness({ thread, branchPullRequest: discovered });
        expect(yield* harness.setWatching(true, {})).toMatchObject({ repository, number: 9 });
        expect(harness.reads()).toBe(1);
        const stale = yield* makeHarness({
          thread,
          branchPullRequest: {
            ...discovered,
            number: 10,
            url: `https://github.com/${repository}/pull/10`,
          },
        });
        expect((yield* stale.setWatching(true, {}).pipe(Effect.flip))._tag).toBe(
          "PullRequestBranchHasNoneError",
        );
        expect(yield* Ref.get(stale.commands)).toEqual([]);
      }
    }),
  );

  it.effect("rejects detached HEAD before reading the host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ thread: branchThread, checkedOutBranch: null });
      expect((yield* harness.setWatching(true, {}).pipe(Effect.flip))._tag).toBe(
        "PullRequestBranchHasNoneError",
      );
      expect(harness.reads()).toBe(0);
      expect(harness.addressedLookups()).toBe(0);
    }),
  );

  it.effect("keeps default watch errors and stops a confirmed watch offline", () =>
    Effect.gen(function* () {
      const readFailure = new PullRequestOperationError({
        operation: "summary",
        detail: "The host is temporarily unavailable.",
      });
      const checkedOut = yield* makeHarness({
        thread: branchThread,
        readFailure,
        matchesCheckout: true,
      });
      expect(yield* checkedOut.setWatching(true, {})).toMatchObject({ number: 9 });
      expect(checkedOut.reads()).toBe(1);

      const authFailure = new PullRequestUnavailableError({ reason: "cli-unauthenticated" });
      const unavailable = yield* makeHarness({ thread: branchThread, readFailure: authFailure });
      expect(yield* unavailable.setWatching(true, {}).pipe(Effect.flip)).toBe(authFailure);

      const watched = makeLink(9, {
        headBranch: "feature",
        watch: {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        },
      });
      // The repository can still be unread right after the server starts.
      for (const project of [makeProject(), { ...makeProject(), repositoryIdentity: null }]) {
        const offline = yield* makeHarness({
          thread: { ...branchThread, pullRequests: [watched] },
          project,
          readFailure: authFailure,
        });
        expect(yield* offline.setWatching(false, {})).toMatchObject({
          number: 9,
          wasWatching: true,
        });
        expect(offline.reads()).toBe(0);
        expect(offline.addressedLookups()).toBe(0);
        expect(yield* Ref.get(offline.commands)).toMatchObject([{ number: 9, watching: false }]);
      }
    }),
  );

  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
        [{ readChecksState: "pending" }, true],
        [{ readChecksState: "failing" }, false],
        [{}, false],
        [
          {
            readFailure: new PullRequestOperationError({
              operation: "summary",
              detail: "The host is temporarily unavailable.",
            }),
          },
          undefined,
        ],
      ];
      for (const [options, checksPending] of cases) {
        const harness = yield* makeHarness(options);
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(result).toMatchObject({ number: 9, wasWatching: false });
        const commands = yield* Ref.get(harness.commands);
        expect(commands).toMatchObject([
          {
            type: "thread.pull-request.watch",
            number: 9,
            watching: true,
            link: { url: "https://github.com/t3tools/t3code/pull/9", source: "agent" },
          },
        ]);
        const [command] = commands;
        expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
          checksPending,
        );
      }
    }),
  );

  it.effect("marks the checks as unknown only when the caller is told nothing about them", () =>
    Effect.gen(function* () {
      for (const [readChecksState, checksUnknown] of [
        ["pending", undefined],
        ["passing", undefined],
        [null, true],
      ] as const) {
        const harness = yield* makeHarness({ readChecksState });
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect("checksState" in result).toBe(checksUnknown !== true);
        const [command] = yield* Ref.get(harness.commands);
        expect(command?.type === "thread.pull-request.watch" && command.checksUnknown).toBe(
          checksUnknown,
        );
      }
    }),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ readChecksState: "passing" });
      const result = yield* harness.setWatching(true, {
        url: "https://github.com/t3tools/t3code/pull/9",
      });
      expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
    }),
  );

  it.effect("reports a missing hosting CLI before saving a watch and still allows unwatch", () =>
    Effect.gen(function* () {
      const missing = new PullRequestUnavailableError({
        reason: "cli-missing",
        provider: SourceControlProviderKind.make("gitlab"),
        requirement: "Install glab on the T3 server's PATH.",
      });
      const harness = yield* makeHarness({ readFailure: missing });
      const target = { url: "https://gitlab.example.com/team/project/-/merge_requests/42" };
      const error = yield* harness.setWatching(true, target).pipe(Effect.flip);
      expect(error).toEqual(missing);
      expect(yield* Ref.get(harness.commands)).toEqual([]);

      yield* harness.setWatching(false, target);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", watching: false },
      ]);
    }),
  );

  it.effect("watches and unwatches a PR named by number alone in the project's repository", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* harness.setWatching(true, { number: 9 });
      yield* harness.setWatching(false, { number: 9 });
      const key = { host: "github.com", repository: "t3tools/t3code", number: 9 };
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { ...key, watching: true },
        { ...key, watching: false },
      ]);
    }),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.gen(function* () {
      const freshMerged = yield* makeHarness({ readState: "merged" });
      expect(
        yield* freshMerged.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
      ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
      expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const merged = makeLink(1, { headBranch: "done" });
      const harness = yield* makeHarness({
        readFailure: new PullRequestUnavailableError({ reason: "cli-missing" }),
        thread: makeThread([
          { ...merged, snapshot: merged.snapshot && { ...merged.snapshot, state: "merged" } },
          makeLink(2, { headBranch: "idle" }),
          makeLink(3, { headBranch: "watched", watch }),
        ]),
      });
      expect(
        yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
      ).toMatchObject({ number: 1, watching: false, state: "merged" });
      expect(
        yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 3 }),
      ).toMatchObject({ watching: true, wasWatching: true });
      expect(
        yield* harness.setWatching(false, { repository: "t3tools/t3code", number: 3 }),
      ).toMatchObject({ wasWatching: true });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", number: 3, watching: true },
        { type: "thread.pull-request.watch", number: 3, watching: false },
      ]);
    }),
  );

  it.effect("re-reads a pull request saved as closed, and watches it only if it reopened", () =>
    Effect.gen(function* () {
      const closed = makeLink(1, { headBranch: "closed" });
      const closedThread = makeThread([
        { ...closed, snapshot: closed.snapshot && { ...closed.snapshot, state: "closed" } },
      ]);
      const stillClosed = yield* makeHarness({ readState: "closed", thread: closedThread });
      expect(
        yield* stillClosed.setWatching(true, { repository: "t3tools/t3code", number: 1 }),
      ).toMatchObject({ watching: false, state: "closed" });
      expect(yield* Ref.get(stillClosed.commands)).toEqual([]);

      const harness = yield* makeHarness({ readState: "open", thread: closedThread });
      yield* harness.setWatching(true, { repository: "t3tools/t3code", number: 1 });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", number: 1, watching: true },
      ]);
    }),
  );

  it.effect("registers a start only when no later stop has run", () =>
    Effect.gen(function* () {
      const target = { url: "https://github.com/t3tools/t3code/pull/9" };
      const holdProject = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const stopped = yield* makeHarness({ holdProject });
      const starting = yield* stopped.setWatching(true, target).pipe(Effect.forkChild);
      yield* Deferred.await(holdProject.reached);
      yield* stopped.setWatching(false, target);
      yield* Deferred.succeed(holdProject.release, undefined);
      expect(yield* Fiber.join(starting)).toMatchObject({ watching: false });
      expect(yield* Ref.get(stopped.commands)).toMatchObject([{ watching: false }]);

      const overlapping = yield* makeHarness({ holdReadsUntil: 2 });
      const first = yield* overlapping.setWatching(true, target).pipe(Effect.forkChild);
      const second = yield* overlapping.setWatching(true, target).pipe(Effect.forkChild);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(yield* Ref.get(overlapping.commands)).toMatchObject([
        { watching: true },
        { watching: true },
      ]);
    }),
  );

  it.effect("watches a PR linked before a repository rename on its existing link", () =>
    Effect.gen(function* () {
      // link_pull_request on the old name stores the old repository with the URL the host reports.
      const linked = makeLink(9, {
        repository: "t3tools/old-name",
        url: "https://github.com/t3tools/new-name/pull/9",
        source: "agent",
        headBranch: "feature",
      });
      const harness = yield* makeHarness({ thread: makeThread([linked]) });
      yield* harness.setWatching(true, { url: "https://github.com/t3tools/new-name/pull/9" });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.pull-request.watch",
          host: "github.com",
          repository: "t3tools/old-name",
          number: 9,
          watching: true,
        },
      ]);
    }),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(1, { headBranch: "feature" })]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
      });
      const error = yield* harness
        .setWatching(true, { repository: "t3tools/t3code", number: 1 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );
});
