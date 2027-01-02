import { APP_NAME } from "@t3tools/shared/appIdentity";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  PullRequestOperationError,
  type OrchestrationProjectShell,
  type PullRequestActionInput,
  type PullRequestDiffResult,
  type PullRequestSubmitReviewInput,
  type PullRequestActivity,
  type PullRequestListInput,
  type PullRequestDetail,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
  type ThreadPullRequestLink,
  type RuntimeMode,
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { McpSchema, type Tool } from "effect/ai";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";

import * as GitManager from "../../../git/GitManager.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as AgentPullRequestEnds from "../../../orchestration-v2/AgentPullRequestEnds.ts";
import { PULL_REQUEST_ENDED_CLOSING } from "../../../orchestration-v2/pullRequestWatch.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { listThreadPullRequests } from "./handlers.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import {
  CHILD_PULL_REQUEST_REPORT_NEXT,
  OPENED_PULL_REQUEST_NEXT,
  PullRequestsToolkit,
  UNLINKED_PULL_REQUEST_NEXT,
} from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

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
  readonly agentEnds?: AgentPullRequestEnds.AgentPullRequestEnds["Service"];
  readonly thread?: PullRequestTestThread | null;
  readonly project?: OrchestrationProjectShell | null;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly generate?: (
    input: PullRequestRef,
  ) => Effect.Effect<
    PullRequestReviewGuideResult & { started: boolean },
    PullRequestOperationError
  >;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1];
}

const NO_GUIDE: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: "head-1" };

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const guideRequests = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const syncRequests = yield* Ref.make<ReadonlyArray<number>>([]);
  const thread = options.thread === undefined ? makeThread([]) : options.thread;
  const project = options.project === undefined ? makeProject() : options.project;
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerDependencies = Layer.mergeAll(
    Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({
      requestSync: (key) => Ref.update(syncRequests, (recorded) => [...recorded, key.number]),
    }),
    Layer.mock(PullRequestWatchService.PullRequestWatchService)({}),
    options.agentEnds === undefined
      ? AgentPullRequestEnds.layer
      : Layer.succeed(AgentPullRequestEnds.AgentPullRequestEnds, options.agentEnds),
    Layer.mock(ProjectService.ProjectService)({
      getShell: () => Effect.succeed(Option.fromNullishOr(project)),
      listShells: () => Effect.succeed(options.projects ?? (project ? [project] : [])),
    }),
    Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({
      get: () => Effect.succeed(NO_GUIDE),
      generate: (input) =>
        Ref.update(guideRequests, (recorded) => [...recorded, input]).pipe(
          Effect.andThen(
            options.generate?.(input) ??
              Effect.succeed({
                ...NO_GUIDE,
                run: {
                  _tag: "Running" as const,
                  headSha: "head-1",
                  startedAt: "2026-10-11T00:00:00.000Z",
                },
                started: true,
              }),
          ),
        ),
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      getThreadShell: (id) =>
        Effect.succeed(id === thread?.id ? v2PullRequestThread(thread) : null),
      dispatch,
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      withSharedProjectReads: (effect) => effect,
      addressedProject: () => Effect.succeed(project ?? undefined),
      ...options.pullRequests,
      summary: (ref, readOptions) =>
        readOptions?.bypassCache === true && thread?.branchPullRequest != null
          ? Effect.succeed({ headBranch: "tools" } as never)
          : (options.pullRequests?.summary?.(ref, readOptions) ??
            Effect.die("pullRequests.summary is not mocked")),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest: () => Effect.succeed(null),
      checkedOutPullRequest: () => Effect.succeed(false),
      pullRequestDetail: ({ reference }) =>
        options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: ({ cwd, reference, diff }) =>
        Effect.gen(function* () {
          const detail = yield* (
            options.git?.pullRequestDetail?.({ cwd, reference }) ??
            options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
            Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            options.pullRequests?.activity?.(reference) ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diffResult =
            diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...reference,
                      ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff: diffResult };
        }),
      ...options.git,
    }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      readCurrentBranch: () => Effect.succeed(thread?.branch ?? null),
    }),
    Layer.mock(WorkspaceFolders.WorkspaceFolders)({
      forThread: () =>
        Effect.succeed({
          folders: (project?.trackedFolders ?? []).map((folder) => ({
            name: folder.name,
            path: folder.path,
            isGitRepository: true,
          })),
          extraRoots: [],
        }),
    }),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    NodeServices.layer,
    ServerSettings.layerTest({}, options.managedPolicy),
    McpToolAccessTestkit.liveThreadsLayer,
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, syncRequests, call };
});

describe("pull request toolkit handlers", () => {
  it.effect("refuses a credential without the pull-requests capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("list_thread_pull_requests", {}, ["preview"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "McpCapabilityUnavailableError",
        capability: "pull-requests",
        threadId: THREAD_ID,
      });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("points a bare thread uuid at the mcp: thread it belongs to", () =>
    Effect.gen(function* () {
      const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
      const harness = yield* makeHarness({
        thread: { ...makeThread([]), id: ThreadId.make(`mcp:${bareId}`) },
      });
      const error = yield* harness
        .call("link_pull_request", { threadId: bareId, number: 123 })
        .pipe(Effect.flip);
      expect(error.message).toBe(
        `Thread ${bareId} was not found. Did you mean \`mcp:${bareId}\`? Thread ids belong to one environment: for a thread on a linked one, find it with \`t3_environment_links\` and pass its \`environmentId\` to a tool that takes one.`,
      );
      expect(error).toMatchObject({ _tag: "OrchestratorMcpFailure", code: "thread_not_found" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/T3Tools/T3Code/pull/123/files",
      });
      expect(result).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 123,
        url: "https://github.com/T3Tools/T3Code/pull/123/files",
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        {
          type: "thread.pull-request.link",
          threadId: THREAD_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          source: "agent",
        },
      ]);
    }),
  );

  it.effect("asks a subagent thread to end with its PR report after it links", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
      });
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/124",
      });
      expect(result).toMatchObject({ number: 124, next: CHILD_PULL_REQUEST_REPORT_NEXT });
    }),
  );

  it.effect("canonicalizes GitCafe links independently of the thread's project host", () =>
    Effect.gen(function* () {
      for (const host of ["git.cafe", "staging.git.cafe"]) {
        for (const project of [makeProject(), makeProject(null)]) {
          for (const target of [
            { host, repository: "PingDotGG/T3Code", number: 21353 },
            { url: `https://${host}/PingDotGG/T3Code/pull/21353` },
            { url: `https://${host}/PingDotGG/T3Code/pulls/21353` },
          ]) {
            const harness = yield* makeHarness({ project });
            const result = yield* harness.call("link_pull_request", target);
            const url = `https://${host}/pingdotgg/t3code/pulls/21353`;
            expect(result).toMatchObject({
              host,
              repository: "pingdotgg/t3code",
              number: 21353,
              url,
            });
            expect(yield* Ref.get(harness.commands)).toMatchObject([
              {
                type: "thread.pull-request.link",
                host,
                repository: "pingdotgg/t3code",
                number: 21353,
                url,
              },
            ]);
          }
        }
      }
    }),
  );

  it.effect.each([
    {
      url: "https://VCS.example.com/review/123456?view=files#comments",
      host: "vcs.example.com",
    },
    { url: "http://VCS.example.com:8080/review/123456", host: "vcs.example.com:8080" },
  ])("preserves an unrecognised URL $url with an explicit repository and number", ({ url, host }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ project: makeProject(null) });
      const result = yield* harness.call("link_pull_request", {
        url,
        repository: "Team/Project",
        number: 123456,
        host: "ignored.example.com",
      });
      expect(result).toEqual({
        host,
        repository: "team/project",
        number: 123456,
        url,
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", host, repository: "team/project", url },
      ]);
    }),
  );

  it.effect("keeps recognised URL fields authoritative over explicit target fields", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/T3Tools/T3Code/pull/123",
        host: "vcs.example.com",
        repository: "team/project",
        number: 456,
      });
      expect(result).toMatchObject({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 123,
      });
    }),
  );

  it.effect("deduplicates and unlinks an unrecognised URL by its explicit key", () =>
    Effect.gen(function* () {
      const url = "https://vcs.example.com/review/123456";
      const harness = yield* makeHarness({
        thread: makeThread([
          makeLink(123456, { host: "vcs.example.com", repository: "team/project", url }),
        ]),
      });
      const input = { url, repository: "Team/Project", number: 123456 };
      expect(yield* harness.call("link_pull_request", input)).toMatchObject({
        alreadyLinked: true,
      });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
      expect(yield* harness.call("unlink_pull_request", input)).toMatchObject({
        host: "vcs.example.com",
        repository: "team/project",
        number: 123456,
        wasLinked: true,
      });
    }),
  );

  it.effect.each([
    { url: "https://vcs.example.com/review/123456", repository: "team/project" },
    { url: "https://vcs.example.com/review/123456", number: 123456 },
    { url: "file:///review/123456", repository: "team/project", number: 123456 },
    { url: "https://github.com/team/project/issues/5", repository: "team/project", number: 5 },
    {
      url: "https://gitlab.acme.com/team/project/-/issues/5",
      repository: "team/project",
      number: 5,
    },
  ])("rejects an invalid or incomplete URL target %j", (input) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness.call("link_pull_request", input).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("rejects a non-PR URL on the project's own self-hosted forge", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "code.acme.com/team/project",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@code.acme.com:team/project.git",
          },
          provider: SourceControlProviderKind.make("gitlab"),
          displayName: "team/project",
        }),
      });
      const error = yield* harness
        .call("link_pull_request", {
          url: "https://code.acme.com/team/project/-/issues/5",
          repository: "team/project",
          number: 5,
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
    }),
  );

  it.effect("builds the URL in the project host's own shape", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "gitlab.com/group/sub/project",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@gitlab.com:group/sub/project.git",
          },
          provider: SourceControlProviderKind.make("gitlab"),
          displayName: "group/sub/project",
        }),
      });
      const result = yield* harness.call("link_pull_request", {
        repository: "group/sub/project",
        number: 42,
      });
      expect(result.url).toBe("https://gitlab.com/group/sub/project/-/merge_requests/42");
      expect(result.host).toBe("gitlab.com");
      const other = yield* harness.call("link_pull_request", {
        host: "gitlab.example.test",
        repository: "team/repo",
        number: 7,
      });
      expect(other.url).toBe("https://gitlab.example.test/team/repo/-/merge_requests/7");
      const onGitHub = yield* harness.call("link_pull_request", {
        host: "github.com",
        repository: "acme/web",
        number: 9,
      });
      expect(onGitHub.url).toBe("https://github.com/acme/web/pull/9");
    }),
  );

  it.effect("links a URL but not a bare number when the project's host is unknown", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "scm.example.test/tfs/collection/project/_git/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "http://dummy:secret@scm.example.test:8080/tfs/Collection/Project/_git/Repo",
          },
          provider: SourceControlProviderKind.make("unknown"),
          displayName: "tfs/collection/project/_git/repo",
        }),
      });
      const error = yield* harness
        .call("link_pull_request", { repository: "tfs/Collection/Project/_git/Repo", number: 124 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestUrlUnavailableError" });

      const supplied = "https://scm.example.test/tfs/Collection/Project/_git/Repo/pullrequest/123";
      const fromUrl = yield* harness.call("link_pull_request", { url: supplied });
      expect(fromUrl).toEqual({
        host: "scm.example.test",
        repository: "tfs/collection/project/_git/repo",
        number: 123,
        url: supplied,
        alreadyLinked: false,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 123, url: supplied },
      ]);
    }),
  );

  it.effect("says when repository is not owner/repo on a known host", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ project: makeProject() });
      const error = yield* harness
        .call("link_pull_request", { repository: "github.com/org/repo", number: 1 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestRepositoryInvalidError" });
      expect(error.message).toContain("owner/repo");
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("treats a duplicate link as alreadyLinked and refreshes its state", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(123)]),
        reject: (command) =>
          command.type === "thread.pull-request.link" ? "already linked" : null,
      });
      const result = yield* harness.call("link_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/123",
      });
      expect(result.alreadyLinked).toBe(true);
      // regression: upstream issue `58810` a settled thread's link kept the state it had at settle time
      expect(yield* Ref.get(harness.syncRequests)).toEqual([123]);
    }),
  );

  it.effect("unlinks a linked pull request and reports a missing one as wasLinked=false", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(5)]),
        reject: (command) =>
          command.type === "thread.pull-request.unlink" && command.number !== 5
            ? "not linked"
            : null,
      });
      const linked = yield* harness.call("unlink_pull_request", {
        repository: "t3tools/t3code",
        number: 5,
      });
      expect(linked).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 5,
        wasLinked: true,
        next: UNLINKED_PULL_REQUEST_NEXT,
      });
      const missing = yield* harness.call("unlink_pull_request", {
        url: "https://github.com/t3tools/t3code/pull/9",
      });
      expect(missing.wasLinked).toBe(false);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.unlink", number: 5 },
      ]);
    }),
  );

  it.effect("reports a dismissed stack member as not linked and leaves it dismissed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(9, { source: "stack-dismissed" })]),
      });
      const result = yield* harness.call("unlink_pull_request", {
        repository: "t3tools/t3code",
        number: 9,
      });
      expect(result.wasLinked).toBe(false);
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("unlinks a PR named by number alone in the project's repository", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ thread: makeThread([makeLink(5)]) });
      expect(yield* harness.call("unlink_pull_request", { number: 5 })).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 5,
        wasLinked: true,
        next: UNLINKED_PULL_REQUEST_NEXT,
      });
      expect(
        yield* harness
          .call("unlink_pull_request", { host: "gitlab.com", number: 5 })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });
    }),
  );

  it.effect("links several pull requests in one call", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
      });
      const url = (number: number) => `https://github.com/t3tools/t3code/pull/${number}`;
      const result = yield* harness.call("link_pull_requests", {
        urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
      });
      expect(result).toEqual({
        linked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [2, 3] }],
        alreadyLinked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [1] }],
        linkedCount: 3,
        invalidUrls: ["https://example.com/not-a-pr"],
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 2, source: "agent" },
        { type: "thread.pull-request.link", number: 3, source: "agent" },
      ]);
      expect(yield* Ref.get(harness.syncRequests)).toEqual([1]);
    }),
  );

  it.effect("unlinks every visible pull request in the given states in one call", () =>
    Effect.gen(function* () {
      const withState = (number: number, state: "open" | "closed" | "merged") => {
        const link = makeLink(number, { headBranch: `branch-${number}` });
        return { ...link, snapshot: { ...link.snapshot!, state } };
      };
      const harness = yield* makeHarness({
        thread: makeThread([
          withState(1, "merged"),
          withState(2, "open"),
          withState(3, "closed"),
          makeLink(4),
          { ...withState(5, "merged"), source: "stack-dismissed" },
        ]),
      });
      const result = yield* harness.call("unlink_pull_requests", {
        states: ["closed", "merged"],
      });
      expect(result).toEqual({
        unlinked: [
          { host: "github.com", repository: "t3tools/t3code", state: "merged", numbers: [1] },
          { host: "github.com", repository: "t3tools/t3code", state: "closed", numbers: [3] },
        ],
        unlinkedCount: 2,
        remaining: 2,
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.unlink", number: 1 },
        { type: "thread.pull-request.unlink", number: 3 },
      ]);
    }),
  );

  it("reports an older Forgejo link's HTTP port when listing thread links", () => {
    const result = listThreadPullRequests(
      makeThread([
        makeLink(42, {
          host: "forge.example",
          url: "http://forge.example:3000/t3tools/t3code/pulls/42",
        }),
      ]),
    );
    expect(result.pullRequests[0]?.host).toBe("forge.example:3000");
  });

  it.effect("lists visible links with host state and derived chain order", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([
          makeLink(3, { headBranch: "feat-c", baseBranch: "feat-b", source: "agent" }),
          makeLink(1, { headBranch: "feat-a", baseBranch: "main", source: "created" }),
          makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a", source: "agent" }),
          makeLink(9, { source: "stack-dismissed" }),
          makeLink(10),
        ]),
      });
      const result = yield* harness.call("list_thread_pull_requests", {});
      expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 10]);
      expect(result.pullRequests[2]).toEqual({
        host: "github.com",
        repository: "t3tools/t3code",
        number: 3,
        url: "https://github.com/t3tools/t3code/pull/3",
        source: "agent",
        watching: false,
        state: "open",
        title: "PR 3",
        headBranch: "feat-c",
        baseBranch: "feat-b",
        isDraft: false,
        stack: { kind: "derived", position: 3, size: 3 },
      });
      expect(result.pullRequests[3]).toMatchObject({
        number: 10,
        state: null,
        title: null,
        headBranch: null,
        stack: null,
      });
      expect(result.chains).toEqual([
        { kind: "derived", numbers: [1, 2, 3] },
        { kind: "derived", numbers: [10] },
      ]);
    }),
  );
});

describe("listThreadPullRequests", () => {
  it("reports a native stack position for each member", () => {
    const stack = {
      kind: "native" as const,
      id: "stack-1",
      number: 1,
      url: "https://github.com/t3tools/t3code/stack/1",
      base: "main",
      layers: [
        { number: 1, headBranch: "a", state: "open" as const },
        { number: 2, headBranch: "b", state: "open" as const },
      ],
    };
    const result = listThreadPullRequests({
      pullRequests: [
        makeLink(2, { stack, source: "stack" }),
        makeLink(1, { stack, source: "created" }),
      ],
    });
    expect(result.pullRequests.map((entry) => [entry.number, entry.stack])).toEqual([
      [1, { kind: "native", position: 1, size: 2 }],
      [2, { kind: "native", position: 2, size: 2 }],
    ]);
    expect(result.chains).toEqual([{ kind: "native", numbers: [1, 2] }]);
  });

  it("gives pull requests built on the same one the same position", () => {
    const result = listThreadPullRequests({
      pullRequests: [
        makeLink(1, { headBranch: "feat-a", baseBranch: "main" }),
        makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a" }),
        makeLink(3, { headBranch: "feat-c", baseBranch: "feat-a" }),
      ],
    });
    expect(result.pullRequests.map((entry) => [entry.number, entry.stack])).toEqual([
      [1, { kind: "derived", position: 1, size: 3 }],
      [2, { kind: "derived", position: 2, size: 3 }],
      [3, { kind: "derived", position: 2, size: 3 }],
    ]);
    expect(result.chains).toEqual([{ kind: "derived", numbers: [1, 2, 3] }]);
  });

  it("pages a large list once through, with each page's stacks whole", () => {
    const thread = {
      pullRequests: [
        makeLink(1, { headBranch: "feat-a" }),
        ...Array.from({ length: 118 }, (_, index) => makeLink(index + 2)),
        makeLink(120, { headBranch: "feat-z", baseBranch: "feat-a" }),
      ],
    };
    const pages = [listThreadPullRequests(thread)];
    for (let next = pages[0]!.nextCursor; next !== null; next = pages.at(-1)!.nextCursor) {
      pages.push(listThreadPullRequests(thread, next));
    }
    expect(pages.map((page) => page.pullRequests.length)).toEqual([50, 50, 20]);
    expect(pages.flatMap((page) => page.pullRequests.map((entry) => entry.number))).toEqual(
      Array.from({ length: 120 }, (_, index) => index + 1),
    );
    const stack = { kind: "derived", numbers: [1, 120] };
    expect(pages.map((page) => page.chains.length)).toEqual([50, 50, 20]);
    expect(pages.map((page) => page.chains.filter((chain) => chain.numbers.length > 1))).toEqual([
      [stack],
      [],
      [stack],
    ]);

    // Unlinking the first page must not shift the cursor past PRs not yet seen.
    const remaining = { pullRequests: thread.pullRequests.slice(50) };
    expect(
      listThreadPullRequests(remaining, pages[0]!.nextCursor!).pullRequests.map(
        (entry) => entry.number,
      ),
    ).toEqual(Array.from({ length: 50 }, (_, index) => index + 51));
  });

  it("filters by state before paging, counting a PR with no known state as open", () => {
    const merged = (number: number) => {
      const link = makeLink(number, { headBranch: `feat-${number}` });
      return { ...link, snapshot: { ...link.snapshot!, state: "merged" as const } };
    };
    const thread = {
      pullRequests: [
        ...Array.from({ length: 50 }, (_, index) => merged(index + 1)),
        ...Array.from({ length: 10 }, (_, index) => makeLink(index + 51)),
      ],
    };
    const open = listThreadPullRequests(thread, undefined, ["open"]);
    expect(open.pullRequests.map((entry) => entry.number)).toEqual(
      Array.from({ length: 10 }, (_, index) => index + 51),
    );
    expect(open.nextCursor).toBeNull();
    expect(listThreadPullRequests(thread, undefined, ["merged"]).nextCursor).toBeNull();
    const unfiltered = listThreadPullRequests(thread);
    expect(unfiltered.pullRequests).toHaveLength(50);
    expect(unfiltered.nextCursor).not.toBeNull();
    expect(listThreadPullRequests(thread, undefined, [])).toEqual(unfiltered);
  });
});

describe("pull request guide tools", () => {
  it.effect(
    "writes guides through the project whose checkout is each pull request's repository",
    () =>
      Effect.gen(function* () {
        const other = {
          ...makeProject({
            canonicalKey: "github.com/acme/web",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:acme/web.git",
            },
            provider: SourceControlProviderKind.make("github"),
            displayName: "acme/web",
            owner: "acme",
            name: "web",
          }),
          id: ProjectId.make("project-web"),
        };
        // A fork's canonical key follows its upstream; its own repository is `origin`.
        const fork = {
          ...makeProject({
            canonicalKey: "github.com/acme/web",
            locator: {
              source: "git-remote",
              remoteName: "upstream",
              remoteUrl: "https://github.com/acme/web.git",
            },
            origin: {
              canonicalKey: "github.com/someone/web",
              remoteUrl: "https://github.com/someone/web.git",
            },
            provider: SourceControlProviderKind.make("github"),
            displayName: "acme/web",
            owner: "acme",
            name: "web",
          }),
          id: ProjectId.make("project-fork"),
        };
        const harness = yield* makeHarness({ projects: [makeProject(), other, fork] });
        const result = yield* harness.call("write_pull_request_guides", {
          pullRequests: [
            { url: "https://github.com/acme/web/pull/7" },
            { repository: "t3tools/t3code", number: 12 },
            { url: "https://github.com/someone/else/pull/1" },
            { url: "https://github.com/someone/web/pull/3" },
          ],
        });
        expect(
          result.guides.map((guide) => [guide.repository, guide.number, guide.outcome]),
        ).toEqual([
          ["acme/web", 7, "started"],
          ["t3tools/t3code", 12, "started"],
          ["someone/else", 1, "failed"],
          ["someone/web", 3, "started"],
        ]);
        expect(result.guides[2]?.detail).toContain("No project in this environment");
        expect(
          (yield* Ref.get(harness.guideRequests)).map((ref) => [ref.projectId, ref.number]),
        ).toEqual([
          ["project-web", 7],
          [PROJECT_ID, 12],
          ["project-fork", 3],
        ]);
      }),
  );

  it.effect("reports an unreadable entry on its own and still writes the rest of the batch", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("write_pull_request_guides", {
        pullRequests: [
          { url: "https://example.com/not-a-pull-request" },
          { repository: "t3tools/t3code" },
          { repository: "t3tools/t3code", number: 5 },
        ],
      });
      expect(result.guides.map((guide) => guide.outcome)).toEqual(["failed", "failed", "started"]);
      expect(result.guides[0]?.detail).toContain("not a recognised pull request URL");
      expect(result.guides[1]?.detail).toContain("Pass url, or number and repository");
      expect((yield* Ref.get(harness.guideRequests)).map((ref) => ref.number)).toEqual([5]);
    }),
  );

  it.effect(
    "reads a guide on a host readable without a checkout through the caller's project",
    () =>
      Effect.gen(function* () {
        const api = makeProject({
          canonicalKey: "bitbucket.org/acme/api",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "git@bitbucket.org:acme/api.git",
          },
          provider: SourceControlProviderKind.make("bitbucket"),
          displayName: "acme/api",
          owner: "acme",
          name: "api",
        });
        const harness = yield* makeHarness({ project: api });
        const result = yield* harness.call("read_pull_request_guide", {
          url: "https://bitbucket.org/acme/web/pull-requests/123",
        });
        expect(result).toMatchObject({
          host: "bitbucket.org",
          repository: "acme/web",
          number: 123,
          guide: null,
          currentHeadSha: "head-1",
        });
      }),
  );

  it.effect("finds an Azure DevOps checkout for a pull request named by its full path", () =>
    Effect.gen(function* () {
      const azure = {
        ...makeProject({
          canonicalKey: "dev.azure.com/org/project/_git/web",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://dev.azure.com/org/project/_git/web",
          },
          provider: SourceControlProviderKind.make("azure-devops"),
          displayName: "org/project/_git/web",
          owner: "org",
          name: "web",
        }),
        id: ProjectId.make("project-azure"),
      };
      const harness = yield* makeHarness({ projects: [makeProject(), azure] });
      const result = yield* harness.call("write_pull_request_guides", {
        pullRequests: [{ host: "dev.azure.com", repository: "org/project/_git/web", number: 9 }],
      });
      expect(result.guides.map((guide) => guide.outcome)).toEqual(["started"]);
      expect((yield* Ref.get(harness.guideRequests)).map((ref) => ref.projectId)).toEqual([
        "project-azure",
      ]);
    }),
  );
});

describe("source control tools", () => {
  const branchThread = {
    ...makeThread([]),
    worktreePath: "/workspace/worktree",
    branch: "tools",
    branchPullRequest: {
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      url: "https://github.com/t3tools/t3code/pull/42",
    },
  };
  const detail = {
    title: "Add tools",
    body: "Adds tools.",
    state: "open",
    isDraft: false,
    visibility: "private",
    author: null,
    headBranch: "tools",
    baseBranch: "main",
    headSha: "abc123",
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    labels: [],
    reviewers: [],
    checks: [
      { name: "CI", status: "success", description: null, url: null },
      { name: "Lint", status: "failure", description: null, url: null },
      { name: "E2E", status: "cancelled", description: null, url: null },
      { name: "Deploy", status: "pending", description: null, url: null },
      {
        name: "Approval",
        status: "action-required",
        description: null,
        url: null,
        placeholder: true,
      },
      { name: "Docs", status: "skipped", description: null, url: null },
    ],
  } as unknown as PullRequestDetail;
  const reviewThread = (id: string, isResolved: boolean) => ({
    id,
    path: "a.ts",
    line: 1,
    side: "right" as const,
    isResolved,
    isOutdated: false,
    comments: [],
  });
  const activity: PullRequestActivity = {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
    commits: [],
  };

  it.effect("reads the thread's branch PR compactly, adding only the sections asked", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      let reviewThreadsTruncated = false;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
          activity: () => Effect.sync(() => ({ ...activity, reviewThreadsTruncated })),
        },
      });
      const compact = yield* harness.call("pull_request_read", {});
      expect(compact).toMatchObject({
        visibility: "private",
        headSha: "abc123",
        checks: { passed: 1, skipped: 1, pending: 1, failed: ["Lint", "E2E"], incomplete: true },
        unresolvedThreads: 1,
      });
      expect(compact.body).toBeUndefined();
      expect(compact.checkRuns).toBeUndefined();
      expect(compact.conversation).toBeUndefined();
      expect(compact.unresolvedThreadsTruncated).toBeUndefined();
      const result = yield* harness.call("pull_request_read", { include: ["body", "threads"] });
      expect(asked[1]).toEqual({
        projectId: PROJECT_ID,
        host: "github.com",
        repository: "t3tools/t3code",
        number: 42,
        allowStale: false,
      });
      expect(result.body).toBe("Adds tools.");
      expect(result.checkRuns).toBeUndefined();
      expect(result.conversation?.comments).toBeUndefined();
      expect(result.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual([
        "open-thread",
      ]);
      // Unfetched threads may be unresolved, so the compact count says it is partial.
      reviewThreadsTruncated = true;
      expect(yield* harness.call("pull_request_read", {})).toMatchObject({
        unresolvedThreads: 1,
        unresolvedThreadsTruncated: true,
      });
      const commentsOnly = yield* harness.call("pull_request_read", { include: ["comments"] });
      expect(commentsOnly.conversation?.truncated).toBe(false);
      const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
      expect(threadsOnly.conversation?.truncated).toBe(true);
    }),
  );

  it.effect("surfaces GitLab approval verdicts with currentApprovers and approvalConfirmed", () =>
    Effect.gen(function* () {
      const base = {
        author: null,
        createdAt: "2026-11-01T00:00:00Z",
        url: null,
        path: null,
      };
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed({ ...detail, provider: "gitlab" } as PullRequestDetail),
          activity: () =>
            Effect.succeed({
              ...activity,
              currentApprovers: [],
              comments: [
                { ...base, id: "note", kind: "issue-comment", body: "Hi", reviewState: null },
                {
                  ...base,
                  id: "approval",
                  kind: "review",
                  body: "",
                  reviewState: "APPROVED",
                  approvalConfirmed: false,
                },
              ],
              commentCount: 2,
            }),
        },
      });
      const result = yield* harness.call("pull_request_read", { include: ["comments"] });
      expect(result.conversation?.currentApprovers).toEqual([]);
      expect(result.conversation?.comments?.map((comment) => comment.id)).toEqual([
        "note",
        "approval",
      ]);
      expect(result.conversation?.comments?.[1]?.approvalConfirmed).toBe(false);
    }),
  );

  it.effect("reads the project once for a pull request's detail, activity and diff", () =>
    Effect.gen(function* () {
      const sharedRead = Context.Reference<{ read: boolean } | null>("test/sharedProjectRead", {
        defaultValue: () => null,
      });
      let projectReads = 0;
      const readProject = Effect.map(sharedRead, (shared) => {
        if (!shared?.read) projectReads += 1;
        if (shared) shared.read = true;
      });
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          withSharedProjectReads: (effect) =>
            Effect.suspend(() => Effect.provideService(effect, sharedRead, { read: false })),
          detail: () => Effect.as(readProject, detail),
          activity: () => Effect.as(readProject, activity),
          diff: () => Effect.as(readProject, { patch: "", truncated: false, nextCursor: null }),
        },
      });
      yield* harness.call("pull_request_read", { include: ["diff"] });
      expect(projectReads).toBe(1);
      // The next call reads fresh.
      yield* harness.call("pull_request_read", { include: ["diff"] });
      expect(projectReads).toBe(2);
    }),
  );

  it.effect("separates skipped and neutral check counts and includes editedAt on comments", () =>
    Effect.gen(function* () {
      const edited = {
        id: "edited",
        author: null,
        body: "Review completed",
        createdAt: "2026-11-01T00:00:00Z",
        editedAt: "2026-11-01T00:03:00Z",
        url: null,
      };
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () =>
            Effect.succeed({
              ...detail,
              checks: [
                { name: "CI", status: "success", description: null, url: null },
                { name: "Docs", status: "skipped", description: null, url: null },
                { name: "Preview", status: "neutral", description: null, url: null },
              ],
            }),
          activity: () =>
            Effect.succeed({
              ...activity,
              comments: [
                { ...edited, kind: "issue-comment" as const, path: null, reviewState: null },
              ],
              commentCount: 1,
              reviewThreads: [{ ...reviewThread("open-thread", false), comments: [edited] }],
            }),
        },
      });
      const result = yield* harness.call("pull_request_read", { include: ["comments", "threads"] });
      expect(result.checks).toEqual({
        passed: 1,
        skipped: 1,
        neutral: 1,
        pending: 0,
        failed: [],
      });
      const shown = {
        author: null,
        body: edited.body,
        createdAt: edited.createdAt,
        editedAt: edited.editedAt,
      };
      expect(result.conversation?.comments).toEqual([
        { id: "edited", kind: "issue-comment", ...shown, path: null, reviewState: null },
      ]);
      expect(result.conversation?.reviewThreads?.[0]?.comments).toEqual([shown]);
    }),
  );

  it.effect("reads the detail through the thread's checkout", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: { activity: () => Effect.succeed(activity) },
        git: {
          pullRequestDetail: ({ cwd }) =>
            Effect.succeed({ ...detail, headSha: cwd === "/workspace/worktree" ? "def456" : "" }),
        },
      });
      expect((yield* harness.call("pull_request_read", {})).headSha).toBe("def456");
    }),
  );

  it.effect("reads an Azure DevOps PR by number at its organization and project", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      const harness = yield* makeHarness({
        project: makeProject({
          canonicalKey: "dev.azure.com/contoso/project/_git/repo",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://contoso@dev.azure.com/contoso/project/_git/repo",
          },
          provider: SourceControlProviderKind.make("azure-devops"),
          displayName: "contoso/project/_git/repo",
          owner: "contoso",
          name: "repo",
        }),
        pullRequests: {
          detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
          activity: () => Effect.succeed(activity),
        },
      });
      const result = yield* harness.call("pull_request_read", { number: 123 });
      expect(result).toMatchObject({
        host: "dev.azure.com",
        repository: "contoso/project/_git/repo",
        number: 123,
        url: "https://dev.azure.com/contoso/project/_git/repo/pullrequest/123",
      });
      expect(asked).toMatchObject([
        { host: "dev.azure.com", repository: "contoso/project/_git/repo", number: 123 },
      ]);
    }),
  );

  it.effect("reads a linked PR by number, keeping a recognised project host", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      const linked = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 55282,
        url: "https://github.com/pingdotgg/t3code/pull/55282",
        source: "agent" as const,
        linkedAt: "2026-12-13T00:00:00Z",
        snapshot: null,
        stack: null,
      };
      const dismissed = {
        host: "github.com",
        repository: "other/repo",
        number: 55282,
        url: "https://github.com/other/repo/pull/55282",
        source: "stack-dismissed" as const,
        linkedAt: "2026-12-12T00:00:00Z",
        snapshot: null,
        stack: null,
      };
      const harness = yield* makeHarness({
        project: { ...makeProject(), repositoryIdentity: null },
        thread: makeThread([dismissed, linked]),
        pullRequests: {
          detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
          activity: () => Effect.succeed(activity),
        },
      });
      const byRepoAndNumber = yield* harness.call("pull_request_read", {
        repository: "pingdotgg/t3code",
        number: 55282,
      });
      expect(byRepoAndNumber).toMatchObject({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 55282,
        url: linked.url,
      });
      const byNumberOnly = yield* harness.call("pull_request_read", { number: 55282 });
      expect(byNumberOnly).toMatchObject({
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 55282,
      });
      expect(asked).toMatchObject([
        { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
        { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
      ]);

      // A recognised project host wins over a link to the same repository and number elsewhere.
      const projectAsked: Array<PullRequestRef> = [];
      const onGitHub = yield* makeHarness({
        thread: makeThread([
          {
            ...linked,
            host: "gitlab.com",
            repository: "t3tools/t3code",
            url: "https://gitlab.com/t3tools/t3code/-/merge_requests/55282",
          },
        ]),
        pullRequests: {
          detail: (ref) => Effect.sync(() => projectAsked.push(ref)).pipe(Effect.as(detail)),
          activity: () => Effect.succeed(activity),
        },
      });
      yield* onGitHub.call("pull_request_read", { number: 55282 });
      expect(projectAsked).toMatchObject([
        { host: "github.com", repository: "t3tools/t3code", number: 55282 },
      ]);
    }),
  );

  it.effect("pages a long conversation and the PR list through the cursors they return", () =>
    Effect.gen(function* () {
      const comment = (body: string) =>
        ({ id: body.slice(0, 8), author: null, body, createdAt: "2026-11-01T00:00:00Z" }) as never;
      const long = (id: string) => ({
        ...reviewThread(id, false),
        comments: [comment("x".repeat(20_000))],
      });
      const listed: Array<PullRequestListInput & { readonly brief?: boolean }> = [];
      const longCursor = "resume:" + JSON.stringify({ cursor: "x".repeat(4096), sent: ["1"] });
      let firstResolved = false;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () =>
            Effect.sync(() => ({
              ...activity,
              reviewThreads: [
                {
                  ...long("first"),
                  isResolved: firstResolved,
                  nextCommentsCursor: "later",
                },
                long("second"),
                reviewThread("done-thread", true),
              ],
            })),
          threadComments: (input) =>
            Effect.succeed(
              input.cursor === "later"
                ? { comments: [comment("reply")], nextCursor: null }
                : { comments: [], nextCursor: null },
            ),
          list: (input) =>
            Effect.sync(() => listed.push(input)).pipe(
              Effect.as({
                viewers: {},
                providers: [],
                entries: [],
                errors: [],
                truncated: input.cursors === undefined,
                nextCursors: input.cursors === undefined ? { "t3tools/t3code": longCursor } : {},
              }),
            ),
        },
      });
      const first = yield* harness.call("pull_request_read", { include: ["threads"] });
      expect(first.conversation?.reviewThreads).toMatchObject([
        { id: "first", moreComments: false, comments: [{}, { body: "reply" }] },
      ]);
      const cursor = first.conversation?.nextCursor;
      expect(cursor).toEqual(expect.any(String));
      const wrongPr = yield* harness
        .call("pull_request_read", { number: 43, cursor: cursor! })
        .pipe(Effect.flip);
      expect(wrongPr._tag).toBe("PullRequestCursorInvalidError");
      // The agent resolves what it read; the next page still starts at the next thread.
      firstResolved = true;
      const second = yield* harness.call("pull_request_read", { cursor: cursor! });
      expect(second.conversation?.comments).toBeUndefined();
      expect(second.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual(["second"]);
      expect(second.conversation?.nextCursor).toBeNull();
      // A cursor past the current end finishes instead of repeating an empty page.
      const stale = Base64Url.encode(
        JSON.stringify({
          threads: 99,
          comments: null,
          includeResolved: false,
          target: { host: "github.com", repository: "t3tools/t3code", number: 42 },
        }),
      );
      const past = yield* harness.call("pull_request_read", { cursor: stale });
      expect(past.conversation).toMatchObject({ reviewThreads: [], nextCursor: null });

      const page = yield* harness.call("pull_request_list", {});
      yield* harness.call("pull_request_list", { cursor: page.nextCursor! });
      expect(listed.map((input) => input.cursors)).toEqual([
        undefined,
        { "t3tools/t3code": longCursor },
      ]);
      expect(listed).toMatchObject([{ brief: true }, { brief: true }]);
      const invalid = yield* harness
        .call("pull_request_read", { cursor: "not-a-cursor" })
        .pipe(Effect.flip);
      expect(invalid._tag).toBe("PullRequestCursorInvalidError");
    }),
  );

  it.effect("asks for a number when the thread's branch has no PR", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness.call("pull_request_read", {}).pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestBranchHasNoneError");
    }),
  );

  it.effect("reads the PR this thread opened before status sync reports it", () =>
    Effect.gen(function* () {
      const asked: Array<PullRequestRef> = [];
      const opened = (headBranch: string) =>
        makeHarness({
          thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
          pullRequests: {
            summary: () => Effect.succeed({ state: "open", headBranch } as never),
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
      const harness = yield* opened("tools");
      yield* harness.call("pull_request_read", {});
      expect(asked).toMatchObject([{ number: 43 }]);

      // Before sync, the host says which branch it came from; another branch's is not this one.
      const moved = yield* opened("old");
      const unsynced = yield* moved.call("pull_request_read", {}).pipe(Effect.flip);
      expect(unsynced._tag).toBe("PullRequestBranchHasNoneError");

      // After a switch to another branch, the PR opened from the old one is not the branch's.
      const switched = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(43, { source: "created", headBranch: "old" })]),
          branch: "new",
        },
      });
      const error = yield* switched
        .call("pull_request_update", { title: "New title" })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestBranchHasNoneError");
    }),
  );

  it.effect("refuses a stale branch PR and an old project's same-named branch by default", () =>
    Effect.gen(function* () {
      const stale = yield* makeHarness({
        thread: { ...branchThread, branch: "new" },
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () => Effect.succeed(activity),
        },
      });
      const guideError = yield* stale.call("read_pull_request_guide", {}).pipe(Effect.flip);
      expect(guideError._tag).toBe("PullRequestBranchHasNoneError");

      const oldProject = yield* makeHarness({
        thread: {
          ...makeThread([
            makeLink(43, {
              source: "created",
              repository: "other/project",
              url: "https://github.com/other/project/pull/43",
              headBranch: "tools",
            }),
          ]),
          branch: "tools",
        },
        pullRequests: {
          detail: () => Effect.succeed(detail),
          activity: () => Effect.succeed(activity),
        },
      });
      const readError = yield* oldProject.call("pull_request_read", {}).pipe(Effect.flip);
      expect(readError._tag).toBe("PullRequestBranchHasNoneError");
    }),
  );

  it.effect("reports the host failure while resolving an implicit guide target", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
        pullRequests: {
          summary: () =>
            Effect.fail(
              new PullRequestOperationError({
                operation: "summary",
                detail: "The host is rate-limited. Retry later.",
              }),
            ),
        },
      });
      const error = yield* harness.call("read_pull_request_guide", {}).pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestForgeError");
      expect(error.message).toContain("The host is rate-limited.");
    }),
  );

  it.effect("continues reads only for their PR", () =>
    Effect.gen(function* () {
      const body =
        "<details><summary>Details</summary>" + "Full finding. ".repeat(30) + "</details>";
      const botComment = {
        id: "status",
        kind: "issue-comment" as const,
        author: { login: "ci", name: null, avatarUrl: null, isBot: true },
        body,
        createdAt: "2026-11-01T00:00:00Z",
        url: null,
        path: null,
        reviewState: null,
      };
      let present = true;
      let artifactReads = 0;
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          detail: ({ number }) =>
            Effect.succeed({
              ...detail,
              number,
              provider: SourceControlProviderKind.make("github"),
              url: `https://github.com/t3tools/t3code/pull/${number}`,
              capabilities: { ...detail.capabilities, artifacts: true },
            }),
          activity: () =>
            Effect.sync(() => ({
              ...activity,
              comments: present ? [botComment] : [],
            })),
          diff: ({ cursor }) =>
            Effect.succeed(
              cursor === undefined
                ? { patch: "first", truncated: true, nextCursor: "second" }
                : { patch: "second", truncated: false, nextCursor: null },
            ),
          artifacts: ({ page }) =>
            Effect.sync(() => {
              artifactReads++;
              return {
                items:
                  page === 1
                    ? []
                    : [
                        {
                          number: 17,
                          name: "Report",
                          author: null,
                          body: "Content",
                          markdown: null,
                          commitSha: "abc123",
                          type: "generic",
                          updatedAt: "2026-11-01T00:00:00Z",
                          truncated: false,
                        },
                      ],
                hasNextPage: page === 1,
              };
            }),
        },
      });
      const first = yield* harness.call("pull_request_read", {
        number: 42,
        include: ["checks", "comments", "diff"],
        artifact: 17,
      });
      const checks = first.passedAndSkippedRunsCursor!;
      const full = first.conversation!.comments![0]!.fullTextCursor!;
      const artifacts = first.artifacts!.nextCursor!;
      const diff = first.diff!.nextCursor!;
      for (const cursor of [checks, full, artifacts, diff]) {
        const error = yield* harness
          .call("pull_request_read", { number: 43, cursor })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestCursorInvalidError");
      }
      expect(artifactReads).toBe(1);
      expect(
        (yield* harness.call("pull_request_read", { number: 42, cursor: checks })).checkRuns,
      ).toContainEqual(expect.objectContaining({ status: "success" }));
      expect(
        (yield* harness.call("pull_request_read", { number: 42, cursor: full })).conversation
          ?.comments?.[0]?.body,
      ).toBe(body);
      expect(
        (yield* harness.call("pull_request_read", { number: 42, cursor: artifacts })).artifacts
          ?.items[0]?.body,
      ).toBe("Content");
      expect(
        (yield* harness.call("pull_request_read", { number: 42, cursor: diff })).diff?.patch,
      ).toBe("second");
      present = false;
      const missing = yield* harness
        .call("pull_request_read", { number: 42, cursor: full })
        .pipe(Effect.flip);
      expect(missing.message).toContain("The comment for this cursor was not found.");
    }),
  );

  it.effect("merges pinned to the head the agent checked", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: (input) => Effect.sync(() => void actions.push(input)),
          summary: () => Effect.succeed({ state: "open" } as never),
        },
      });
      const result = yield* harness.call("pull_request_merge", {
        expectedHeadSha: "abc123",
        method: "squash",
        auto: true,
      });
      expect(result).toMatchObject({ number: 42, state: "open" });
      expect(actions).toMatchObject([
        {
          number: 42,
          action: "enable-auto-merge",
          expectedHeadSha: "abc123",
          mergeMethod: "squash",
        },
      ]);
    }),
  );

  it.effect("a merge is tracked as the thread's own while the host makes it, except auto", () =>
    Effect.gen(function* () {
      const agentEnds = Context.get(
        yield* Layer.build(AgentPullRequestEnds.layer),
        AgentPullRequestEnds.AgentPullRequestEnds,
      );
      const tracked: Array<ReadonlyArray<boolean>> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        agentEnds,
        pullRequests: {
          runAction: () =>
            Effect.sync(() => {
              const ends = [...(agentEnds.byThread.get(THREAD_ID)?.values() ?? [])];
              tracked.push(
                [42, 43].map((number) =>
                  ends.some((end) =>
                    AgentPullRequestEnds.endsPullRequest(end, {
                      host: "github.com",
                      repository: "t3tools/t3code",
                      number,
                    }),
                  ),
                ),
              );
              return undefined;
            }),
          summary: () => Effect.succeed({ state: "open" } as never),
        },
      });
      yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123", auto: true });
      yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
      expect(tracked).toEqual([
        [false, false],
        [true, false],
      ]);
    }),
  );

  it.effect("a merge whose state cannot be read back is reported as done", () =>
    Effect.gen(function* () {
      const unreadable = new PullRequestOperationError({
        operation: "summary",
        detail: "GitHub returned an unreadable getPullRequestSummary response.",
      });
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: () => Effect.undefined,
          summary: () => Effect.fail(unreadable),
        },
      });
      const merged = yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
      expect(merged).toMatchObject({ number: 42, state: null });
      expect(merged.note).toContain("The host accepted the merge");
      expect(merged.note).toContain(unreadable.message);
      expect(merged.note).toContain("Do not merge again");
      const auto = yield* harness.call("pull_request_merge", {
        expectedHeadSha: "abc123",
        auto: true,
      });
      expect(auto.note).toContain("Auto-merge is on");

      const refused = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          runAction: () => Effect.fail(unreadable),
          summary: () => Effect.die("a refused merge has nothing to read back"),
        },
      });
      const error = yield* refused
        .call("pull_request_merge", { expectedHeadSha: "abc123" })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestForgeError");
    }),
  );

  it.effect("a stack merge pins every open layer up to the PR", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      let lowerHead: string | undefined = "bbb";
      let targetHead = "stale";
      const layer = (number: number, state: "open" | "merged", headSha: string | undefined) => ({
        number,
        state,
        ...(headSha === undefined ? {} : { headSha }),
        headBranch: `layer-${number}`,
      });
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          mergeLandsStack: () => Effect.succeed(false),
          stack: (_input, options) =>
            options?.bypassCache !== true || options.includeDetails !== false
              ? Effect.die("a merge must pin fresh heads with one read")
              : Effect.succeed({
                  id: "stack-1",
                  number: 7,
                  url: "https://github.com/acme/app/stacks/7",
                  base: "main",
                  layers: [
                    layer(40, "merged", "aaa"),
                    layer(41, "open", lowerHead),
                    layer(42, "open", targetHead),
                    layer(43, "open", "ddd"),
                  ],
                }),
          runAction: (input) =>
            Effect.sync(() => {
              actions.push(input);
              return input.replyWithSummary ? ({ state: "merged" } as never) : undefined;
            }),
          summary: () => Effect.die("the merge was already confirmed"),
        },
      });
      const result = yield* harness.call("pull_request_merge", {
        expectedHeadSha: "ccc",
        stack: true,
      });
      expect(result).toMatchObject({ number: 42, state: "merged" });
      expect(actions).toMatchObject([
        {
          number: 42,
          action: "merge",
          stackNumber: 7,
          expectedStackHeads: [
            { number: 41, headSha: "bbb" },
            { number: 42, headSha: "ccc" },
          ],
        },
      ]);
      const fullHead = "c0ffee1234567890abcdef1234567890abcdef12";
      targetHead = fullHead;
      yield* harness.call("pull_request_merge", { expectedHeadSha: "c0ffee1", stack: true });
      expect(actions[1]?.expectedStackHeads).toEqual([
        { number: 41, headSha: "bbb" },
        { number: 42, headSha: fullHead },
      ]);
      lowerHead = undefined;
      const unpinned = yield* harness
        .call("pull_request_merge", { expectedHeadSha: "ccc", stack: true })
        .pipe(Effect.flip);
      expect(unpinned._tag).toBe("PullRequestForgeError");
      expect(actions).toHaveLength(2);
    }),
  );

  it.effect("a stack merge first links an unstacked chain of PRs, when the host can", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      const linkInputs: Array<unknown> = [];
      let linkable = true;
      const stack = {
        id: "stack-1",
        number: 7,
        url: "https://github.com/acme/app/stacks/7",
        base: "main",
        layers: [41, 42].map((number) => ({
          number,
          state: "open" as const,
          headSha: `head-${number}`,
          headBranch: `layer-${number}`,
        })),
      };
      const harness = yield* makeHarness({
        thread: {
          ...branchThread,
          pullRequests: [
            makeLink(41),
            makeLink(42),
            makeLink(39, { source: "stack-dismissed" }),
            makeLink(40, { repository: "acme/other" }),
          ],
        },
        pullRequests: {
          mergeLandsStack: () => Effect.succeed(false),
          stack: () => Effect.succeed(null),
          linkStack: (input) =>
            Effect.sync(() => {
              linkInputs.push(input);
              return linkable ? stack : null;
            }),
          runAction: (input) =>
            Effect.sync(() => {
              actions.push(input);
              return { state: "merged" } as never;
            }),
        },
      });
      const merge = harness.call("pull_request_merge", { expectedHeadSha: "head-42", stack: true });
      expect(yield* merge).toMatchObject({ number: 42, state: "merged" });
      expect(actions).toMatchObject([
        {
          stackNumber: 7,
          expectedStackHeads: [
            { number: 41, headSha: "head-41" },
            { number: 42, headSha: "head-42" },
          ],
        },
      ]);

      // Only PRs linked to this thread may join: 39 was dismissed and 40 is another repository's.
      expect(linkInputs).toMatchObject([
        { number: 42, action: "merge", expectedHeadSha: "head-42", allowed: [41, 42] },
      ]);

      linkable = false;
      expect((yield* Effect.flip(merge))._tag).toBe("PullRequestForgeError");
      expect(actions).toHaveLength(1);
    }),
  );

  it.effect("a stack merge is a plain merge where that lands the layers below", () =>
    Effect.gen(function* () {
      const actions: Array<PullRequestActionInput> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          mergeLandsStack: () => Effect.succeed(true),
          stack: () => Effect.die("a plain merge pins no stack"),
          runAction: (input) =>
            Effect.sync(() => {
              actions.push(input);
              return { state: "merged" } as never;
            }),
        },
      });
      yield* harness.call("pull_request_merge", { expectedHeadSha: "ccc", stack: true });
      expect(actions).toHaveLength(1);
      expect(actions[0]).not.toHaveProperty("stackNumber");
    }),
  );

  it.effect("re-running checks reopens a watch that saw its checks finish", () =>
    Effect.gen(function* () {
      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: "abc123",
        failedChecks: ["test"],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const rerun = (checksPending: boolean | undefined, reran: boolean) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            thread: {
              ...branchThread,
              pullRequests: [
                makeLink(42, {
                  watch: checksPending === undefined ? watch : { ...watch, checksPending },
                }),
              ],
            },
            pullRequests: {
              rerunChecks: () => Effect.succeed([{ name: "test", rerun: reran, detail: null }]),
            },
          });
          yield* harness.call("ci_rerun", {});
          return yield* Ref.get(harness.commands);
        });
      expect(yield* rerun(false, true)).toMatchObject([
        { type: "thread.pull-request-watch.checks-reopen", threadId: THREAD_ID },
      ]);
      // Nothing re-ran, or the watch has no answer to clear.
      expect(yield* rerun(false, false)).toEqual([]);
      expect(yield* rerun(undefined, true)).toEqual([]);
    }),
  );

  it.effect("opens a PR from the thread's worktree and links it even if dismissed", () =>
    Effect.gen(function* () {
      const opened: Array<{
        readonly cwd: string;
        readonly draft: boolean | undefined;
        readonly private: boolean | undefined;
      }> = [];
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
          worktreePath: "/workspace/worktree",
        },
        git: {
          createPullRequest: (input) =>
            Effect.sync(() =>
              opened.push({ cwd: input.cwd, draft: input.draft, private: input.private }),
            ).pipe(
              Effect.as({
                status: "created" as const,
                url: "https://github.com/t3tools/t3code/pull/43",
                number: 43,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
            ),
        },
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
        draft: true,
        private: true,
      });
      expect(result).toMatchObject({ number: 43, created: true });
      expect(opened).toEqual([{ cwd: "/workspace/worktree", draft: true, private: true }]);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 43, source: "created" },
      ]);
    }),
  );

  it.effect("opens a PR from the one repository inside a project folder that is not one", () =>
    Effect.gen(function* () {
      const opened: Array<string> = [];
      const harness = yield* makeHarness({
        project: {
          ...makeProject(null),
          trackedFolders: [{ path: "/workspace/project/site", name: "site", discovered: true }],
        },
        git: {
          createPullRequest: (input) =>
            Effect.sync(() => opened.push(input.cwd)).pipe(
              Effect.as({
                status: "created" as const,
                url: "https://github.com/t3tools/t3code/pull/43",
                number: 43,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
            ),
        },
      });
      yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
      expect(opened).toEqual(["/workspace/project/site"]);
    }),
  );

  it.effect("opens a PR from a project folder that is a repository without a remote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-root-" });
      yield* fs.makeDirectory(`${root}/.git`);
      const opened: Array<string> = [];
      const harness = yield* makeHarness({
        project: {
          ...makeProject(null),
          workspaceRoot: root,
          trackedFolders: [{ path: `${root}/site`, name: "site", discovered: true }],
        },
        git: {
          createPullRequest: (input) =>
            Effect.sync(() => opened.push(input.cwd)).pipe(
              Effect.as({
                status: "created" as const,
                url: "https://github.com/t3tools/t3code/pull/43",
                number: 43,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
            ),
        },
      });
      yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
      expect(opened).toEqual([root]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "fails with a clear error when a non-Git project folder holds several repositories",
    () =>
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [
              { path: "/workspace/project/site", name: "site", discovered: true },
              { path: "/workspace/project/api", name: "api", discovered: true },
            ],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        const error = yield* harness
          .call("pull_request_create", { title: "Add tools", body: "Adds tools." })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestForgeError");
        expect(error.message).toContain("holds several (site, api)");
        expect(opened).toEqual([]);
      }),
  );

  it.effect("links the PR it opened and says when its labels were not added", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([]),
        git: {
          createPullRequest: (input) =>
            Effect.succeed({
              status: "created" as const,
              url: "https://github.com/t3tools/t3code/pull/43",
              number: 43,
              baseBranch: "main",
              headBranch: "tools",
              title: input.title,
              labelsAdded: false,
            }),
        },
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
        labels: ["skip"],
      });
      expect(result).toMatchObject({ number: 43, note: expect.stringContaining("labels") });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 43, source: "created" },
      ]);
    }),
  );

  it.effect("links the PR it opened and says when it could not be made a draft", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([]),
        git: {
          createPullRequest: (input) =>
            Effect.succeed({
              status: "created" as const,
              url: "https://github.com/t3tools/t3code/pull/43",
              number: 43,
              baseBranch: "main",
              headBranch: "tools",
              title: input.title,
              notDrafted: "This host cannot draft a change request.",
            }),
        },
      });
      const result = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
        draft: true,
      });
      expect(result).toMatchObject({
        number: 43,
        url: "https://github.com/t3tools/t3code/pull/43",
        created: true,
        note: "It is open, and was not made a draft: This host cannot draft a change request. Say so, and leave it open.",
      });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.link", number: 43, source: "created" },
      ]);
    }),
  );

  it.effect("says the branch was pushed and why the PR did not open", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([]),
        git: {
          createPullRequest: () =>
            Effect.fail(
              new GitManager.GitPullRequestNotOpenedError({
                cwd: "/repo",
                branch: "tools",
                push: "pushed",
                pushedTo: "origin/tools",
                cause: new SourceControlProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "listChangeRequests",
                  cwd: "/repo",
                  detail:
                    "GitHub API rate limit exceeded. Requests resume at 2026-11-30 18:05:00 UTC.",
                }),
              }),
            ),
        },
      });
      const error = yield* Effect.flip(
        harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." }),
      );
      expect(error).toMatchObject({ _tag: "PullRequestForgeError" });
      expect(error.message).toContain(
        "Pushed tools to origin/tools, but could not open the pull request.",
      );
      expect(error.message).toContain("Requests resume at 2026-11-30 18:05:00 UTC.");
    }),
  );

  describe("pull_request_create and the repository's push hooks", () => {
    const opened = (title: string) => ({
      status: "created" as const,
      url: "https://github.com/t3tools/t3code/pull/43",
      number: 43,
      baseBranch: "main",
      headBranch: "tools",
      title,
    });
    type PushHooks = Parameters<
      GitManager.GitManager["Service"]["createPullRequest"]
    >[0]["pushHooks"];
    const unapproved = (
      digest: string,
      files = ["/workspace/worktree/.husky/pre-push"],
      commands: ReadonlyArray<{ readonly name: string; readonly command: string }> = [],
    ) => new GitManager.GitPushHooksUnapprovedError({ branch: "tools", files, commands, digest });
    /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
    const hooked = (digest: () => string) => {
      const attempts: Array<PushHooks> = [];
      const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
        Effect.suspend(() => {
          attempts.push(input.pushHooks);
          const hooks = input.pushHooks;
          return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
            ? Effect.succeed(opened(input.title))
            : Effect.fail(unapproved(digest()));
        });
      return { attempts, createPullRequest };
    };
    const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
      ...makeThread([]),
      runtimeMode,
      worktreePath: "/workspace/worktree",
    });
    const args = { title: "Add tools", body: "Adds tools." };
    /** A sessionless client: it is asked by the call's answer and calls again with the reply. */
    const asClient = (
      elicitation: boolean,
      reply?: { readonly action: string; readonly state: string },
    ) => {
      const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(McpClientInput.McpClientInput, { request }),
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2026-07-28",
              clientCapabilities: new McpSchema.ClientCapabilities(
                elicitation ? { elicitation: {} } : {},
              ),
              ...(reply === undefined
                ? {}
                : {
                    inputResponses: { "push-hooks": { action: reply.action } },
                    requestState: reply.state,
                  }),
            }),
          ),
        );
      return { request, provide };
    };

    it.effect("a Full access thread pushes as it always has", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({
          thread: { ...lowerThread("full-access") },
          git,
        });
        const client = asClient(true);
        const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(git.attempts).toEqual([undefined]);
        expect(Ref.getUnsafe(client.request)).toBeUndefined();
      }),
    );

    it.effect("keeps a bot's open details blocks and shortens the collapsed ones in them", () =>
      Effect.gen(function* () {
        const collapsed = `<details class="open" open-x="1" title= open><summary><img title='Was alt="Passed"' data-alt="Passed" alt='Failed'> Build</summary>${"x".repeat(500)}</details>`;
        const body = ['<details class="files" open>', '<details title="1 < 2 > 0" open>']
          .map((tag) => `${tag}\nNeeds approval: **pkg/proxy/OWNERS**\n\n${collapsed}\n</details>`)
          .join("\n\n");
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.succeed({
                ...activity,
                comments: [
                  {
                    id: "status",
                    kind: "issue-comment",
                    author: { login: "prow", name: null, avatarUrl: null, isBot: true },
                    body,
                    createdAt: "2026-07-01T00:00:00Z",
                    url: null,
                    path: null,
                    reviewState: null,
                  },
                ],
                commentCount: 1,
              }),
          },
        });
        const read = yield* harness.call("pull_request_read", { include: ["comments"] });
        const marker = `[Failed Build: ${collapsed.length} characters left out, read with fullTextCursor]`;
        expect(read.conversation?.comments?.[0]?.body).toBe(body.replaceAll(collapsed, marker));
      }),
    );

    it.effect.each([
      ["a Supervised thread", { thread: lowerThread("approval-required") }],
      ["an Auto-accept edits thread", { thread: lowerThread("auto-accept-edits") }],
      ["an Auto thread", { thread: lowerThread("auto") }],
      [
        "a Full access thread in plan mode",
        { thread: { ...lowerThread("full-access"), interactionMode: "plan" as const } },
      ],
      [
        "a Full access thread above the administrator's limit",
        {
          thread: lowerThread("full-access"),
          managedPolicy: {
            organization: "Example Corp",
            lockedSettings: [],
            limits: { maxRuntimeMode: "auto" },
          },
        },
      ],
    ] as const)("%s runs no hook before a person is asked", ([, options]) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ ...options, git });
        const client = asClient(true);
        yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
        // The only attempt approved no hook, so it pushed nothing.
        expect(git.attempts).toEqual([{ approvedDigest: null }]);
        const asked = Ref.getUnsafe(client.request);
        expect(asked?.requestState).toBe("digest-1 1");
        expect(asked?.inputRequests).toEqual({
          "push-hooks": {
            method: "elicitation/create",
            params: {
              mode: "form",
              message:
                "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
              requestedSchema: { type: "object", properties: {} },
            },
          },
        });
      }),
    );

    it.effect("names every file the approval covers", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: () =>
              Effect.fail(
                unapproved("digest-1", [
                  "/workspace/worktree/.husky/_/pre-push",
                  "/workspace/worktree/.husky/_/h",
                  "/workspace/worktree/.husky/pre-push",
                ]),
              ),
          },
        });
        const client = asClient(true);
        yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
        expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
          "Push tools and run this repository's hook files .husky/_/pre-push, .husky/_/h and .husky/pre-push (contents digest-1)?",
        );
      }),
    );

    it.effect("names the hooks Git's configuration defines, each command on one line", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: () =>
              Effect.fail(
                unapproved(
                  "digest-1",
                  ["/workspace/worktree/.husky/pre-push"],
                  [
                    { name: "checks", command: "pnpm run checks" },
                    { name: "notify", command: "echo done\n\nApprove?" },
                  ],
                ),
              ),
          },
        });
        const client = asClient(true);
        yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
        expect(JSON.stringify(Ref.getUnsafe(client.request)?.inputRequests)).toContain(
          JSON.stringify(
            'Push tools and run this repository\'s hook file .husky/pre-push and its configured hooks checks ("pnpm run checks") and notify ("echo done\\n\\nApprove?") (contents digest-1)?',
          ).slice(1, -1),
        );
      }),
    );

    it.effect("leaves the branch and hooks it names with the thread's session until answered", () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
          createPullRequest: (input) =>
            input.pushHooks !== undefined &&
            input.pushHooks !== "off" &&
            input.pushHooks.approvedDigest === "digest-1"
              ? Effect.succeed(opened(input.title))
              : Effect.fail(
                  unapproved(
                    "digest-1",
                    ["/workspace/worktree/.husky/pre-push", "/home/dev/.githooks/pre-push"],
                    [{ name: "checks", command: "pnpm run checks" }],
                  ),
                ),
        };
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const message =
          'Push tools and run this repository\'s hook files .husky/pre-push and /home/dev/.githooks/pre-push and its configured hook checks ("pnpm run checks") (contents digest-1)?';
        const withSessions = (client: ReturnType<typeof asClient>) =>
          Effect.provideService(McpClientInput.McpClientInput, {
            request: client.request,
            sessions,
          });

        const asking = asClient(true);
        yield* harness
          .call("pull_request_create", args)
          .pipe(withSessions(asking), asking.provide, Effect.flip);
        expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toMatchObject({
          message,
          pushHooks: {
            branch: "tools",
            files: [".husky/pre-push", "/home/dev/.githooks/pre-push"],
            commands: [{ name: "checks", command: "pnpm run checks" }],
          },
        });

        const answering = asClient(true, {
          action: "accept",
          state: Ref.getUnsafe(asking.request)!.requestState!,
        });
        yield* harness
          .call("pull_request_create", args)
          .pipe(withSessions(answering), answering.provide);
        expect(yield* sessions.findApprovalRequest(THREAD_ID, message)).toBeUndefined();
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("an answer ends its own request and leaves another call's waiting", () =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        // Two branches of one repository: the same hooks, so the same digest and count.
        let branch = "tools";
        const git: Pick<GitManager.GitManager["Service"], "createPullRequest"> = {
          createPullRequest: (input) =>
            input.pushHooks !== undefined && input.pushHooks !== "off"
              ? input.pushHooks.approvedDigest === "digest-1"
                ? Effect.succeed(opened(input.title))
                : Effect.fail(
                    new GitManager.GitPushHooksUnapprovedError({
                      branch,
                      files: ["/workspace/worktree/.husky/pre-push"],
                      commands: [],
                      digest: "digest-1",
                    }),
                  )
              : Effect.succeed(opened(input.title)),
        };
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const ask = Effect.gen(function* () {
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: client.request,
              sessions,
            }),
            client.provide,
            Effect.flip,
          );
          return Ref.getUnsafe(client.request)!;
        });
        const question = (named: string) =>
          `Push ${named} and run this repository's hook file .husky/pre-push (contents digest-1)?`;

        yield* ask;
        branch = "docs";
        const second = yield* ask;
        const answering = asClient(true, { action: "accept", state: second.requestState! });
        yield* harness.call("pull_request_create", args).pipe(
          Effect.provideService(McpClientInput.McpClientInput, {
            request: answering.request,
            sessions,
          }),
          answering.provide,
        );

        expect(yield* sessions.findApprovalRequest(THREAD_ID, question("docs"))).toBeUndefined();
        expect(yield* sessions.findApprovalRequest(THREAD_ID, question("tools"))).toMatchObject({
          pushHooks: { branch: "tools" },
        });
      }).pipe(Effect.provide(McpProviderSessions.layer)),
    );

    it.effect("pushes with the hooks a person approved", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const client = asClient(true, { action: "accept", state: "digest-1 1" });
        const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(result).not.toHaveProperty("note");
        expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
        expect(Ref.getUnsafe(client.request)).toBeUndefined();
      }),
    );

    it.effect.each(["decline", "cancel"])("pushes nothing when the person answers %s", (action) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const client = asClient(true, { action, state: "digest-1 1" });
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(client.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
        });
        expect(git.attempts).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("pushes nothing after a decline, also when the hooks it named are gone", () =>
      Effect.gen(function* () {
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            // Removed while the person read the question: a push now would run no hook.
            createPullRequest: (input) =>
              Effect.sync(() => {
                attempts.push(input.pushHooks);
                return opened(input.title);
              }),
          },
        });
        const client = asClient(true, { action: "decline", state: "digest-1 1" });
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(client.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
        });
        expect(attempts).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("counts the approvals it asks for across a sessionless client's calls", () =>
      Effect.gen(function* () {
        // Rewritten before every push: no approval is ever for what the push would run.
        let version = 0;
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.suspend(() => {
                attempts.push(input.pushHooks);
                return Effect.fail(unapproved(`digest-${++version}`));
              }),
          },
        });
        let reply: { readonly action: string; readonly state: string } | undefined;
        for (const state of ["digest-1 1", "digest-2 2", "digest-3 3"]) {
          const client = asClient(true, reply);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(Ref.getUnsafe(client.request)?.requestState).toBe(state);
          reply = { action: "accept", state };
        }
        const last = asClient(true, reply);
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(last.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "This repository's push hooks kept changing while approval was asked. Nothing was pushed.",
        });
        expect(Ref.getUnsafe(last.request)).toBeUndefined();
        // The third approval is tried too.
        expect(attempts.at(-1)).toEqual({ approvedDigest: "digest-3" });
      }),
    );

    it.effect("asks again when the hooks are not the ones the person approved", () =>
      Effect.gen(function* () {
        // Edited after the question went out: the approval was for other contents.
        const git = hooked(() => "digest-2");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const client = asClient(true, { action: "accept", state: "digest-1 1" });
        yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
        expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
        const asked = Ref.getUnsafe(client.request);
        expect(asked?.requestState).toBe("digest-2 2");
        expect(JSON.stringify(asked?.inputRequests)).toContain("(contents digest-2)");
      }),
    );

    it.effect("asks again when the hooks change between the approval and the push", () =>
      Effect.gen(function* () {
        let digest = "digest-1";
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.suspend(() => {
                attempts.push(input.pushHooks);
                const hooks = input.pushHooks;
                if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
                // The approved attempt finds the hook rewritten as its push starts.
                if (hooks.approvedDigest === "digest-1") digest = "digest-2";
                return Effect.fail(unapproved(digest));
              }),
          },
        });
        const client = asClient(true, { action: "accept", state: "digest-1 1" });
        yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
        expect(attempts).toEqual([{ approvedDigest: "digest-1" }]);
        expect(Ref.getUnsafe(client.request)?.requestState).toBe("digest-2 2");
      }),
    );

    /** A client with a session that approves every request, and what it was asked. */
    const approvingSession = () => {
      const asked: Array<string> = [];
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2025-06-18",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
            }),
          ),
          Effect.provideService(McpSchema.McpServerClient, {
            getClient: Effect.succeed({
              elicit: (request: { readonly message: string }) =>
                Effect.sync(() => {
                  asked.push(request.message);
                  return { action: "accept" as const, content: {} };
                }),
            }),
          } as never),
        );
      return { asked, provide };
    };
    /** Hooks that are rewritten as each of the first `changes` approved pushes starts. */
    const changingHooks = (changes: number) => {
      let version = 1;
      const attempts: Array<PushHooks> = [];
      const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
        Effect.suspend(() => {
          attempts.push(input.pushHooks);
          const hooks = input.pushHooks;
          if (hooks === undefined || hooks === "off") return Effect.die("unexpected");
          if (hooks.approvedDigest === `digest-${version}` && version <= changes) version++;
          return hooks.approvedDigest === `digest-${version}`
            ? Effect.succeed(opened(input.title))
            : Effect.fail(unapproved(`digest-${version}`));
        });
      return { attempts, createPullRequest };
    };

    it.effect("pushes with the last approval it asks for", () =>
      Effect.gen(function* () {
        const git = changingHooks(2);
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = approvingSession();
        const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(session.asked).toHaveLength(3);
        expect(git.attempts).toEqual([
          { approvedDigest: null },
          { approvedDigest: "digest-1" },
          { approvedDigest: "digest-2" },
          { approvedDigest: "digest-3" },
        ]);
      }),
    );

    it.effect("stops asking after three approvals when the hooks keep changing", () =>
      Effect.gen(function* () {
        const git = changingHooks(3);
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = approvingSession();
        const error = yield* harness
          .call("pull_request_create", args)
          .pipe(session.provide, Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          message:
            "This repository's push hooks kept changing while approval was asked. Nothing was pushed.",
        });
        expect(session.asked).toHaveLength(3);
        expect(git.attempts).toHaveLength(4);
      }),
    );

    it.effect("pushes without a prompt when the push would run no hook", () =>
      Effect.gen(function* () {
        const attempts: Array<PushHooks> = [];
        const harness = yield* makeHarness({
          thread: lowerThread(),
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => {
                attempts.push(input.pushHooks);
                return opened(input.title);
              }),
          },
        });
        const client = asClient(true);
        const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(result).not.toHaveProperty("note");
        // Still not an unrestricted push: a hook that appears later needs the approval too.
        expect(attempts).toEqual([{ approvedDigest: null }]);
        expect(Ref.getUnsafe(client.request)).toBeUndefined();
      }),
    );

    it.effect.each([
      [
        "did not declare elicitation",
        <A, E>(call: Effect.Effect<A, E>) => asClient(false).provide(call),
      ],
      ["is an in-process caller", <A, E>(call: Effect.Effect<A, E>) => call],
    ] as const)("pushes with hooks off for a client that %s, and says so", ([, provide]) =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const result = yield* provide(harness.call("pull_request_create", args));
        expect(result).toMatchObject({
          number: 43,
          created: true,
          note: "The repository's push hooks were not run, because this client cannot ask a person to approve them.",
        });
        expect(git.attempts).toEqual([{ approvedDigest: null }, "off"]);
      }),
    );

    describe("in a thread whose adapter shows the request to the person", () => {
      const UNCONFIRMED = `${APP_NAME} has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.`;
      const question = (branch = "tools") =>
        `Push ${branch} and run this repository's hook file .husky/pre-push (contents digest-1)?`;
      /** The thread's requests, kept for an adapter that passes on what the person answered. */
      const shown = Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
        const provide =
          (client: ReturnType<typeof asClient>) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            effect.pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: client.request,
                sessions,
              }),
              client.provide,
            );
        return { sessions, provide };
      });
      /** One call that ends asking; returns the state its request went out with. */
      const ask = (
        harness: Effect.Success<ReturnType<typeof makeHarness>>,
        provide: Effect.Success<typeof shown>["provide"],
      ) =>
        Effect.gen(function* () {
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
          return Ref.getUnsafe(client.request)!.requestState!;
        });

      it.effect("a reply that accepts pushes nothing when the person approved nothing", () =>
        Effect.gen(function* () {
          const { provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
          // The attempt that asked, and none after the reply.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("pushes once the person approved the request in the app", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

          const result = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })));
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
          // One approval is one push: the same reply sent again is not one.
          const again = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(again).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toHaveLength(2);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("a reply that accepts pushes nothing when the person declined in the app", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), false);
          // A later answer does not replace the person's first.
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect.each(["decline", "cancel"])(
        "pushes nothing when the reply is %s, whatever the app recorded",
        (action) =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action, state })), Effect.flip);
            expect(error).toMatchObject({
              message:
                "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
            });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("an approval of one request does not let another through", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          // Two branches of one repository: the same hooks, so the same digest and count.
          let branch = "tools";
          const attempts: Array<PushHooks> = [];
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: (input) =>
                Effect.suspend(() => {
                  attempts.push(input.pushHooks);
                  const hooks = input.pushHooks;
                  return hooks !== undefined && hooks !== "off" && hooks.approvedDigest === null
                    ? Effect.fail(
                        new GitManager.GitPushHooksUnapprovedError({
                          branch,
                          files: ["/workspace/worktree/.husky/pre-push"],
                          commands: [],
                          digest: "digest-1",
                        }),
                      )
                    : Effect.succeed(opened(input.title));
                }),
            },
          });
          const tools = yield* ask(harness, provide);
          branch = "docs";
          const docs = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question("tools"), true);

          const other = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state: docs })), Effect.flip);
          expect(other).toMatchObject({ message: UNCONFIRMED });
          // The approved request's id under another request's state is not its approval either.
          const mixed = yield* harness.call("pull_request_create", args).pipe(
            provide(
              asClient(true, {
                action: "accept",
                state: `digest-2 1 request=${tools.split(" request=")[1]}`,
              }),
            ),
            Effect.flip,
          );
          expect(mixed).toMatchObject({ message: UNCONFIRMED });
          expect(attempts).toEqual([{ approvedDigest: null }, { approvedDigest: null }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("an approval given before the thread's session was replaced is not kept", () =>
        Effect.gen(function* () {
          const { sessions, provide } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const state = yield* ask(harness, provide);
          yield* sessions.answerApprovalRequests(THREAD_ID, question(), true);
          // A server that restarted has no requests either.
          yield* sessions.clear(THREAD_ID);

          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
          expect(error).toMatchObject({ message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          // Calling again, without the reply, asks the person again.
          expect(yield* ask(harness, provide)).toMatch(/^digest-1 1 request=/);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      /** A client with a session; `answer` is what happens between the request and its reply. */
      const sessionClient = (answer: (message: string) => Effect.Effect<void>) => {
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              }),
            ),
            Effect.provideService(McpSchema.McpServerClient, {
              getClient: Effect.succeed({
                elicit: (request: { readonly message: string }) =>
                  answer(request.message).pipe(
                    Effect.as({ action: "accept" as const, content: {} }),
                  ),
              }),
            } as never),
          );
        return { provide };
      };

      it.effect("over a session, a reply that accepts pushes nothing without the person", () =>
        Effect.gen(function* () {
          const { sessions } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const error = yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
              sessions,
            }),
            sessionClient(() => Effect.void).provide,
            Effect.flip,
          );
          expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          expect(yield* sessions.findApprovalRequest(THREAD_ID, question())).toBeUndefined();
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );

      it.effect("over a session, pushes once the person approved the request in the app", () =>
        Effect.gen(function* () {
          const { sessions } = yield* shown;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const result = yield* harness.call("pull_request_create", args).pipe(
            Effect.provideService(McpClientInput.McpClientInput, {
              request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
              sessions,
            }),
            sessionClient((message) => sessions.answerApprovalRequests(THREAD_ID, message, true))
              .provide,
          );
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }).pipe(Effect.provide(McpProviderSessions.layer)),
      );
    });

    it.effect("asks a client with a session over that session and waits for the answer", () =>
      Effect.gen(function* () {
        const git = hooked(() => "digest-1");
        const harness = yield* makeHarness({ thread: lowerThread(), git });
        const session = approvingSession();
        const result = yield* harness.call("pull_request_create", args).pipe(session.provide);
        expect(result).toMatchObject({ number: 43, created: true });
        expect(session.asked).toEqual([
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
        ]);
        expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
      }),
    );
  });

  it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
    Effect.gen(function* () {
      const calls: Array<object> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          respondToThread: ({ threadId, body, resolved }) =>
            Effect.sync(() => {
              calls.push({ threadId, body, resolved });
              return threadId === "locked-thread"
                ? {
                    resolutionError: new PullRequestOperationError({
                      operation: "setThreadResolution",
                      detail: "Locked.",
                    }),
                  }
                : {};
            }),
        },
      });
      const result = yield* harness.call("pull_request_respond", {
        reviewThreadId: "open-thread",
        body: "Fixed.",
        resolved: true,
      });
      expect(result).toMatchObject({ replied: true, resolved: true });
      expect(calls).toEqual([{ threadId: "open-thread", body: "Fixed.", resolved: true }]);
      const partial = yield* harness
        .call("pull_request_respond", {
          reviewThreadId: "locked-thread",
          body: "Fixed.",
          resolved: true,
        })
        .pipe(Effect.flip);
      expect(partial.message).toContain("The reply was posted");
      const error = yield* harness
        .call("pull_request_respond", { body: "Done", resolved: true })
        .pipe(Effect.flip);
      expect(error._tag).toBe("PullRequestNothingToDoError");
    }),
  );

  it.effect("places review comments by the diff page that shows their line", () =>
    Effect.gen(function* () {
      const reviews: Array<PullRequestSubmitReviewInput> = [];
      const pages: Record<string, PullRequestDiffResult> = {
        first: {
          patch:
            "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
          truncated: false,
          nextCursor: "second",
        },
        second: {
          patch:
            "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n" +
            "diff --git a/old.ts b/renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n",
          truncated: false,
          nextCursor: null,
        },
      };
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
          submitReview: (input) => Effect.sync(() => void reviews.push(input)),
        },
      });
      yield* harness.call("pull_request_review", {
        verdict: "request-changes",
        body: "Two things.",
        comments: [
          { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
          { path: "a.ts", line: 1, side: "old", body: "Keep this." },
          { path: "renamed.ts", line: 2, startLine: 1, body: "Check rename." },
        ],
      });
      expect(reviews).toMatchObject([
        {
          number: 42,
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            {
              path: "b.ts",
              position: { kind: "added", newLine: 10 },
              startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
            },
            { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
            {
              path: "renamed.ts",
              oldPath: "old.ts",
              position: { kind: "added", newLine: 2 },
              startPosition: { kind: "context", oldLine: 1, newLine: 1, side: "right" },
            },
          ],
        },
      ]);
      expect(reviews[0]!.comments[0]).not.toHaveProperty("oldPath");
      expect(reviews[0]!.comments[1]).not.toHaveProperty("oldPath");

      // A line the diff never shows fails before anything is posted.
      const error = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "a.ts", line: 40, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(error.message).toContain("a.ts line 40 (new side) is not in this PR's diff");
      expect(reviews).toHaveLength(1);

      // A range whose start the diff shows names its end, the line that is missing.
      const rangeError = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(rangeError.message).toContain("b.ts line 40 (new side) is not in this PR's diff");

      // A range whose end the diff shows still names its start.
      const startError = yield* harness
        .call("pull_request_review", {
          verdict: "comment",
          comments: [{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }],
        })
        .pipe(Effect.flip);
      expect(startError.message).toContain("b.ts line 2 (new side) is not in this PR's diff");
      expect(reviews).toHaveLength(1);
    }),
  );

  it.effect("pins a review to the head the caller read, and approves only with one", () =>
    Effect.gen(function* () {
      const reviews: Array<PullRequestSubmitReviewInput> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          submitReview: (input) => Effect.sync(() => void reviews.push(input)),
        },
      });
      yield* harness.call("pull_request_review", {
        verdict: "approve",
        expectedHeadSha: "abc1234def5678",
      });
      expect(reviews).toMatchObject([{ verdict: "approve", expectedHeadSha: "abc1234def5678" }]);

      const error = yield* harness
        .call("pull_request_review", { verdict: "approve" })
        .pipe(Effect.flip);
      expect(error.message).toContain("expectedHeadSha");
      expect(reviews).toHaveLength(1);

      yield* harness.call("pull_request_review", { verdict: "comment", body: "A question." });
      expect(reviews).toHaveLength(2);
      expect(reviews[1]).not.toHaveProperty("expectedHeadSha");
    }),
  );

  it.effect("updates labels, requests reviewers by login, and closes the PR", () =>
    Effect.gen(function* () {
      const calls: Array<unknown> = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          summary: () =>
            Effect.succeed({ provider: SourceControlProviderKind.make("github") } as never),
          setLabels: (input) =>
            Effect.sync(() => void calls.push(["labels", input.labels, input.applied])),
          reviewerCandidates: (input) =>
            Effect.succeed({
              candidates: [
                {
                  id: "MDQ6VXNlcjE=",
                  kind: "user",
                  login: input.query === "Octo" ? "octo" : "x",
                  name: null,
                  avatarUrl: null,
                  isRequested: false,
                },
                {
                  id: "core",
                  kind: "team",
                  login: "acme/core",
                  name: null,
                  avatarUrl: null,
                  isRequested: false,
                },
              ],
            } as never),
          requestReviewers: (input) =>
            Effect.sync(() => void calls.push(["reviewers", input.reviewers])),
          runAction: (input) => Effect.sync(() => void calls.push(["action", input.action])),
        },
      });
      yield* harness.call("pull_request_update", {
        addLabels: ["bug"],
        removeLabels: ["wip"],
        requestReviewers: ["Octo", "acme/core"],
        state: "closed",
      });
      expect(calls).toEqual([
        ["labels", ["bug"], true],
        ["labels", ["wip"], false],
        [
          "reviewers",
          [
            { id: "MDQ6VXNlcjE=", kind: "user" },
            { id: "core", kind: "team" },
          ],
        ],
        ["action", "close"],
      ]);
      const unknown = yield* harness
        .call("pull_request_update", { requestReviewers: ["nobody"] })
        .pipe(Effect.flip);
      expect(unknown.message).toContain("No reviewer named nobody");
    }),
  );

  it.effect(
    "returns providerVersion from pull_request_read and forwards expectedProviderVersion on merge and update without synthesizing one when omitted",
    () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed({ ...detail, providerVersion: 7 }),
            activity: () => Effect.succeed(activity),
            runAction: (input) =>
              Effect.sync(() => {
                actions.push(input);
                return undefined;
              }),
            summary: () =>
              Effect.succeed({
                provider: SourceControlProviderKind.make("bitbucket-data-center"),
                projectId: PROJECT_ID,
                repository: "t3tools/t3code",
                number: 42,
                providerVersion: 8,
                title: "Add tools",
                url: "https://github.com/t3tools/t3code/pull/42",
                state: "merged",
                headBranch: "tools",
                baseBranch: "main",
                closedAt: null,
                mergedAt: "2026-10-12T00:00:00Z",
                updatedAt: "2026-10-12T00:00:00Z",
                observedAt: 1,
                checksState: null,
                reviewDecision: null,
              }),
          },
        });
        const read = yield* harness.call("pull_request_read", {});
        expect(read.providerVersion).toBe(7);

        const merged = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          expectedProviderVersion: 7,
        });
        expect(merged.state).toBe("merged");
        expect(merged.next).toBe(PULL_REQUEST_ENDED_CLOSING);

        yield* harness.call("pull_request_update", {
          state: "closed",
          expectedProviderVersion: 7,
        });
        yield* harness.call("pull_request_update", { state: "open" });

        expect(actions.map((a) => [a.action, a.expectedProviderVersion])).toEqual([
          ["merge", 7],
          ["close", 7],
          ["reopen", undefined],
        ]);
      }),
  );

  it.effect("refuses multiple writes on a versioned PR before editing it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const harness = yield* makeHarness({
        thread: branchThread,
        pullRequests: {
          summary: () => Effect.succeed({ providerVersion: 7, headBranch: "tools" } as never),
          update: () => Effect.sync(() => void writes.push("update")),
          runAction: ({ action }) => Effect.sync(() => void writes.push(action)),
        },
      });
      for (const input of [
        { title: "New title", state: "closed" },
        { ready: false, state: "closed" },
      ] as const) {
        const error = yield* harness
          .call("pull_request_update", {
            ...input,
            number: 42,
            expectedProviderVersion: 7,
          })
          .pipe(Effect.flip);
        expect(error.message).toContain("Update one operation at a time");
      }
      expect(writes).toEqual([]);
      yield* harness.call("pull_request_update", {
        number: 42,
        state: "closed",
        expectedProviderVersion: 7,
      });
      expect(writes).toEqual(["close"]);
    }),
  );

  it.effect("returns OPENED_PULL_REQUEST_NEXT for top-level pull_request_create", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: makeThread([]),
        git: {
          createPullRequest: (input) =>
            Effect.succeed({
              status: "created" as const,
              url: "https://github.com/t3tools/t3code/pull/43",
              number: 43,
              baseBranch: "main",
              headBranch: "tools",
              title: input.title,
            }),
        },
      });
      const created = yield* harness.call("pull_request_create", {
        title: "Add tools",
        body: "Adds tools.",
      });
      expect(created.next).toBe(OPENED_PULL_REQUEST_NEXT);
    }),
  );

  it.effect(
    "notes unsearched hosts in pull_request_list and omits nextCursor guidance on the last page",
    () =>
      Effect.gen(function* () {
        let nextCursors: Record<string, string> = {};
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            list: () =>
              Effect.succeed({
                viewers: {},
                providers: [
                  {
                    host: "code.acme.test",
                    kind: SourceControlProviderKind.make("forgejo"),
                    searchesOnHost: false,
                    actions: [],
                    projectCount: 1,
                    configured: true,
                    detail: null,
                  },
                ],
                entries: [],
                errors: [],
                truncated: Object.keys(nextCursors).length > 0,
                nextCursors,
              }),
          },
        });
        const lastPage = yield* harness.call("pull_request_list", { query: "oauth" });
        expect(lastPage.note).toBe(
          "query was not applied on code.acme.test, which cannot search PRs. PRs from there may not match: check each one.",
        );
        nextCursors = { k: "c2" };
        const morePages = yield* harness.call("pull_request_list", { query: "oauth" });
        expect(morePages.note).toBe(
          "query was not applied on code.acme.test, which cannot search PRs. PRs from there may not match: check each one, and follow nextCursor for more.",
        );
      }),
  );
});
