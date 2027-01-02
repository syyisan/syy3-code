import { SourceControlProviderKind } from "@t3tools/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  GitManagerError,
  ProjectId,
  EventId,
  ProviderInstanceId,
  MessageId,
  RuntimeRequestId,
  RunId,
  type OrchestrationV2Run,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type PullRequestSummary,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as EventSink from "./EventSink.ts";
import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;

function at(offsetMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(NOW_MS + offsetMs);
}

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt">;

function shell(overrides: Partial<SettlementShell> = {}): SettlementShell {
  return {
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-1"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "idle",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
    createdAt: at(-30 * DAY_MS),
    updatedAt: at(-10 * DAY_MS),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

function persistedLink(
  state: "open" | "merged" | null,
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] {
  return {
    host: "example.test",
    repository: "owner/repository",
    number: 42,
    url: "https://example.test/owner/repository/pull/42",
    source: "manual",
    linkedAt: DateTime.formatIso(linkedAt),
    snapshot:
      state === null
        ? null
        : {
            state,
            title: "Pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: DateTime.formatIso(linkedAt),
            syncedAt: DateTime.formatIso(linkedAt),
            ...(state === "merged" && { mergedAt: DateTime.formatIso(at(-1_000)) }),
          },
    stack: null,
  };
}

describe("isAutoSettlementCandidate", () => {
  it("settles a thread whose only background work is a command left running", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    // A pull request watch whose checks finished holds nothing, yet still keeps the thread.
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("never settles, or keeps snoozed, a thread whose guest is waiting on the owner", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({ pendingGuestMessageCount: 1 }),
        NOW_MS,
      ),
    ).toBe(false);
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
      pendingGuestMessageCount: 1,
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(false);
  });

  it("keeps snoozed threads snoozed until a fresh failure or timer wake", () => {
    const snoozed = shell({
      snoozedUntil: at(60 * 60 * 1_000),
      snoozedAt: at(-60 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(snoozed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: snoozed.snoozedAt }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: null }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
  });
});

describe("resolveAutoSettlementAt", () => {
  it("counts an agent-linked pull request only when it shares a stack with an owned one", () => {
    const merged = (number: number, source: "manual" | "agent", mergedAt: DateTime.Utc) => {
      const link = persistedLink("merged", at(-60 * 60_000));
      return {
        ...link,
        number,
        source,
        snapshot: { ...link.snapshot!, mergedAt: DateTime.formatIso(mergedAt) },
      };
    };
    const owned = merged(42, "manual", at(-30 * 60_000));
    const upper = merged(43, "agent", at(-5 * 60_000));
    const stack = {
      kind: "native" as const,
      id: "stack-1",
      number: 1,
      url: "https://example.test/owner/repository/stacks/1",
      base: "main",
      layers: [42, 43].map((number) => ({
        number,
        state: "merged" as const,
        headBranch: `feature-${number}`,
      })),
    };
    // The user resumed the thread between the two merges.
    const settle = (pullRequests: NonNullable<SettlementShell["pullRequests"]>) =>
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({
          latestUserMessageAt: at(-10 * 60_000),
          latestRunCompletedAt: at(-100),
          pullRequests,
        }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      });
    expect(settle([owned, upper])).toBeNull();
    expect(
      settle([
        { ...owned, stack },
        { ...upper, stack },
      ]),
    ).toEqual(at(-100));
  });

  it("settles with a pull request the thread created", () => {
    const thread = shell({
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [{ ...persistedLink("merged", at(-5 * 60_000)), source: "created" }],
    });
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: null,
        autoSettleOnMerge: true,
      }),
    ).toEqual(at(-100));
  });

  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = {
      ...thread,
      branch: "review/pr-42",
      worktreePath: "/reviews/pr-42",
      branchPullRequest: null,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    const open = { ...persistedLink("open", at(-60_000)), number: 43 };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review, open] },
      }),
    ).toBeNull();

    // A checked-out fork can have a different local branch name.
    const branchPullRequest = { ...link, projectId: thread.projectId };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("keeps threads with a PR from inactivity settlement only when asked", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        linkedPullRequest: {
          projectId: ProjectId.make("project-1"),
          repository: "owner/repo",
          number: 1,
          url: "https://example.test/owner/repo/pull/1",
        },
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
      }),
    ).toEqual(at(-4 * DAY_MS));
  });

  it("settles an idle thread with an open persisted link only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    // Even a PR from another checkout keeps the thread's own merge from settling it.
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("settles an idle thread whose link was never synced only while retention is off", () => {
    const input = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [persistedLink(null, at(-5 * DAY_MS))],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
      autoSettleKeepPullRequests: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
  });

  it("uses the latest activity time when the inactivity window elapses", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunRequestedAt: at(-4 * DAY_MS),
      latestRunStartedAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    const input = {
      thread: idle,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: 5 }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleAfterDays: null }),
    ).toBeNull();
  });

  it("anchors an empty thread's inactivity at its creation time", () => {
    const input = {
      thread: shell({ createdAt: at(-3 * DAY_MS) }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 2,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell({ createdAt: at(-DAY_MS) }),
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...input.thread, lastSnoozeWakeAt: at(-DAY_MS) },
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves the activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: {
        state: "merged" as const,
        mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)),
      },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: shell(),
        pullRequest: { state: "closed", closedAt: DateTime.formatIso(at(-1)) },
        autoSettleOnMerge: false,
      }),
    ).toEqual(shell().createdAt);
  });

  it("settles on merge after automatic agent wakes, but not after the thread is resumed", () => {
    const woken = shell({
      latestUserMessageAt: at(-30 * 60 * 1_000),
      latestResumingMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunRequestedAt: at(-30 * 60 * 1_000),
      latestRunCompletedAt: at(-29 * 60 * 1_000),
    });
    const input = {
      thread: woken,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-29 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...woken, latestResumingMessageAt: at(-30 * 60 * 1_000) },
      }),
    ).toBeNull();
  });

  it("does not settle on pull requests that were already merged when linked", () => {
    const link = (number: number, linkedAt: DateTime.Utc, mergedAt: DateTime.Utc) => ({
      host: "example.test",
      repository: "owner/repository",
      number,
      url: `https://example.test/owner/repository/pull/${number}`,
      source: "manual" as const,
      linkedAt: DateTime.formatIso(linkedAt),
      snapshot: {
        state: "merged" as const,
        title: "Pull request",
        headBranch: `feature-${number}`,
        baseBranch: "main",
        isDraft: false,
        updatedAt: DateTime.formatIso(mergedAt),
        syncedAt: DateTime.formatIso(linkedAt),
        mergedAt: DateTime.formatIso(mergedAt),
      },
      stack: null,
    });
    const recorded = link(1, at(-50 * 60 * 1_000), at(-55 * 60 * 1_000));
    const input = {
      thread: shell({
        latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
        latestRunCompletedAt: at(-45 * 60 * 1_000),
        pullRequests: [recorded],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: {
          ...input.thread,
          pullRequests: [recorded, link(2, at(-90 * 60 * 1_000), at(-40 * 60 * 1_000))],
        },
      }),
    ).toEqual(at(-45 * 60 * 1_000));
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");

describe("autoSettlementSettingsKey", () => {
  it("distinguishes a project that inherits the threshold from one that disables it", () => {
    const inherits = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleOnMerge: true } },
    });
    const never = ThreadSettlementService.autoSettlementSettingsKey({
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [PROJECT_ID]: { sidebarAutoSettleOnMerge: true, sidebarAutoSettleAfterDays: null },
      },
    });
    assert.notStrictEqual(inherits, never);
  });
});

type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

function makeProject(
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell {
  return {
    id,
    title: `Project ${id}`,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: NOW,
  };
}

function makeThread(id: string, overrides: Partial<SettlementShell> = {}): SettlementShell {
  return shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });
}

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

function makeSnapshot(
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot {
  return {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects,
    threads,
    archivedThreads: [],
  };
}

function makePullRequestSummary(input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: input.projectId,
    repository: input.repository,
    number: input.number,
    title: "Pull request",
    url: `https://example.test/${input.repository}/pull/${input.number}`,
    state: input.state,
    headBranch: "feature",
    baseBranch: "main",
    updatedAt: input.updatedAt ?? NOW,
  };
}

function makeBranchPullRequest(state: "open" | "closed" | "merged") {
  return {
    number: 42,
    title: "Pull request",
    url: "https://example.test/owner/repository/pull/42",
    baseRef: "main",
    headRef: "feature",
    state,
    repositoryKey: "example.test/owner/repository",
    updatedAt: NOW,
    closedAt: state === "closed" ? NOW : null,
    mergedAt: state === "merged" ? NOW : null,
  } satisfies GitManager.GitBranchPullRequest;
}

// GitManager rereads git state on request, and by default whenever its
// remembered answer is merged or closed.
function readsFreshGitState(
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean {
  return (
    options?.refresh === true ||
    options?.freshGitState === true ||
    options?.confirmTerminal !== false
  );
}

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly damagedThreadIds?: ReadonlySet<ThreadId>;
  readonly unreadablePaths?: ReadonlyArray<string>;
  readonly onExists?: (path: string) => Effect.Effect<void>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult | void>;
  readonly onCloseIdle?: () => Effect.Effect<void>;
  readonly hasActiveSubprocess?: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReadCount = yield* Ref.make(0);
  const snapshotReads = yield* Queue.unbounded<number>();
  const candidateReads = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsReadCount = yield* Ref.make(0);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const summaryRecovery = yield* Ref.make<ReadonlyArray<boolean | undefined>>([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const observedEvents = yield* Queue.unbounded<EventId>();
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const branchPullRequest: GitManager.GitManager["Service"]["branchPullRequest"] = (
    input,
    lookupOptions,
  ) =>
    Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
      Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
    );
  const pullRequestSummary: PullRequestService.PullRequestService["Service"]["summary"] = (
    input,
    readOptions,
  ) =>
    Effect.gen(function* () {
      yield* Ref.update(summaryCalls, (calls) => [...calls, input]);
      yield* Ref.update(summaryRecovery, (values) => [
        ...values,
        readOptions?.recoverTransientFailure,
      ]);
      return yield* (
        options.pullRequestSummary?.(input, readOptions) ??
        Effect.succeed(
          makePullRequestSummary({
            ...input,
            state: "open",
          }),
        )
      );
    });

  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) => {
    if (command.type !== "thread.auto-settle") {
      return Effect.die(new Error(`Unexpected command: ${command.type}`));
    }
    return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
      Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
      Effect.as({ sequence: 1, storedEvents: [] }),
    );
  };

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.update(settingsReadCount, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(settings)),
    ),
    updateSettings,
    updateProviderInstance: () => Effect.die("Unexpected provider mutation"),
    updateProjectSettingsOverrides: () => Effect.die("Unexpected project settings update"),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: (listOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.projects.filter(
              (project) => listOptions?.projectIds?.includes(project.id) ?? true,
            ),
          ),
        ),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Ref.update(candidateReads, (reads) => [...reads, threadId]).pipe(
          Effect.andThen(Ref.updateAndGet(snapshotReadCount, (count) => count + 1)),
          Effect.tap((count) => Queue.offer(snapshotReads, count)),
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      getShellSnapshot: (readOptions) => {
        if (options.projections) return options.projections.getShellSnapshot(readOptions);
        // A settle script's last check reads only ids, lineage and settlement fields.
        const shells = (archived: boolean) =>
          (options.currentThreads ?? []).filter(
            (thread) =>
              thread.deletedAt === null &&
              thread.worktreePath === readOptions?.worktreePath &&
              (thread.archivedAt !== null) === archived,
          ) as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
        return Effect.sync(() => ({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: shells(false),
          archivedThreads: shells(true),
        }));
      },
      getWorktreeUse: (projectId, worktreePath, isUsed) => {
        if (options.projections) {
          return options.projections.getWorktreeUse(projectId, worktreePath, isUsed);
        }
        const inWorktree = (options.currentThreads ?? []).filter(
          (thread) => thread.deletedAt === null && thread.worktreePath === worktreePath,
        );
        // Settle scripts read only ids, lineage and settlement fields from these shells.
        const shells = (archived: boolean) =>
          inWorktree.filter(
            (thread) => (thread.archivedAt !== null) === archived,
          ) as unknown as ReadonlyArray<OrchestrationV2ThreadShell>;
        return Effect.succeed({
          worktree: {
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: shells(false),
            archivedThreads: shells(true),
          },
          unknownThreadIds: [...(options.damagedThreadIds ?? [])],
        });
      },
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamReactorEvents: EventSink.reactorEventsOf(() =>
        Stream.fromPubSub(domainEvents).pipe(
          Stream.tap((event) => Queue.offer(observedEvents, event.id)),
        ),
      ),
      dispatch,
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) =>
        Queue.offer(closedIdle, input).pipe(Effect.andThen(options.onCloseIdle?.() ?? Effect.void)),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.map((result) => result ?? ({ status: "no-script" } as const)),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest,
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: pullRequestSummary,
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: options.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) =>
        options.unreadablePaths?.includes(path)
          ? Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "exists",
                pathOrDescriptor: path,
              }),
            )
          : (options.onExists?.(path) ?? Effect.void).pipe(
              Effect.as(options.existingWorktreePaths?.includes(path) ?? false),
            ),
    }),
    Path.layer,
  ).pipe(
    // Reuse the test's database, so what a harness stores outlives it as across a restart.
    Layer.provideMerge(
      Layer.unwrap(
        Effect.serviceOption(SqlClient.SqlClient).pipe(
          Effect.map(
            Option.match({
              onNone: () => SqlitePersistence.layerMemory,
              onSome: (sql) => Layer.succeed(SqlClient.SqlClient, sql),
            }),
          ),
        ),
      ),
    ),
  );

  return {
    activation,
    settings,
    snapshots,
    snapshotReadCount,
    settingsReadCount,
    snapshotReads,
    candidateReads,
    commands,
    branchCalls,
    summaryCalls,
    summaryRecovery,
    invalidatedCwds,
    closedIdle,
    scriptRuns,
    observedEvents,
    // The projection queues a settlement's script in the same write as the event.
    publishEvent: (event: OrchestrationV2DomainEvent) => {
      const settledAt =
        event.type === "thread.settled" && event.payload.worktreePath !== null
          ? event.payload.settledAt
          : null;
      return (
        settledAt === null
          ? Effect.void
          : Effect.serviceOption(SqlClient.SqlClient).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.die("publishing a settlement needs the test database"),
                  onSome: (sql) => sql`
                    INSERT INTO pending_settle_scripts (thread_id, settled_at)
                    VALUES (${event.threadId}, ${DateTime.formatIso(settledAt)})
                    ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
                  `,
                }),
              ),
              Effect.orDie,
            )
      ).pipe(Effect.andThen(PubSub.publish(domainEvents, event)));
    },
    updateSettings,
    publishRefresh: PubSub.publish(pullRequestRefreshes, 1),
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
    }),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provideMerge(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};
const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("skips settings and PR decisions for recent branchless threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 32 }, (_, index) =>
        makeThread(`recent-${index}`, {
          updatedAt: DateTime.makeUnsafe(NOW),
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
        }),
      );
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        assert.deepEqual(yield* Ref.get(fixture.commands), []);
        assert.deepEqual(yield* Ref.get(fixture.branchCalls), []);
        assert.equal(yield* Ref.get(fixture.settingsReadCount), 2);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 1 });
        yield* Queue.take(fixture.snapshotReads);
        yield* service.drain;
        assert.deepEqual(
          new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          new Set(threads.map((thread) => thread.id)),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("settles a merged pull request stored only in the thread links", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("merged-link", {
        pullRequests: [
          {
            host: "example.test",
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
            source: "manual",
            linkedAt: "2026-08-20T00:00:00.000Z",
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
            stack: null,
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("looks up the branch of a thread whose links are all another thread's work", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const link = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const thread = makeThread("agent-link", {
        branch: "feature",
        pullRequests: [
          {
            ...link,
            source: "agent",
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: NOW },
          },
        ],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: () =>
          Effect.succeed({ ...makeBranchPullRequest("merged"), number: 43, mergedAt: NOW }),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles an idle thread with an open persisted link on the inactivity sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("open-link", {
        pullRequests: [persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"))],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps idle unlinked branch threads with an open PR under retention", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const link = persistedLink("open", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"));
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [
          {
            ...link,
            snapshot: { ...link.snapshot!, state: "merged", mergedAt: "2026-07-01T00:00:00.000Z" },
          },
        ],
      });
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, reused, reusedOwner, noPr, merged, failed]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, noPr.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not auto-settle a thread whose terminal has an active subprocess", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("active-terminal");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
        },
        hasActiveSubprocess: ({ threadId }) => Effect.succeed(threadId === thread.id),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const commands = yield* Ref.get(fixture.commands);
        expect(commands.map((command) => command.threadId)).toEqual([thread.id]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("stops settling the rest of a sweep once auto-settlement is turned off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      // Sweeps settle 8 threads at a time, so the ninth starts after a dispatch turned it off.
      const threads = Array.from({ length: 9 }, (_, index) => makeThread(`idle-${index}`));
      let disable: Effect.Effect<unknown> = Effect.void;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(threads),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 3 },
        onDispatch: () => disable,
      });
      disable = fixture.updateSettings({ sidebarAutoSettleAfterDays: null });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        const settled = (yield* Ref.get(fixture.commands)).map((command) => command.threadId);
        expect(settled).not.toContain(threads[8]!.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of a settled parent and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const child = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        const marker = appThread("marker", "settled");
        for (const thread of [
          parent,
          empty,
          recent,
          busy,
          marker,
          child("pinned", { pinnedAt: DateTime.makeUnsafe(NOW) }),
          child("opted-out", { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const run = (threadId: ThreadId, status: "running" | "completed"): OrchestrationV2Run => ({
          id: RunId.make(`run:${threadId}`),
          threadId,
          ordinal: 1,
          providerInstanceId: parent.providerInstanceId,
          modelSelection: parent.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: DateTime.makeUnsafe(NOW),
          startedAt: DateTime.makeUnsafe(NOW),
          completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
          checkpointId: null,
          contextHandoffId: null,
        });
        for (const payload of [run(recent.id, "completed"), run(busy.id, "running")]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          const commands = yield* Ref.get(fixture.commands);
          expect(commands.map((command) => command.threadId).toSorted()).toEqual([
            empty.id,
            recent.id,
          ]);
          for (const command of commands) {
            expect(command.snapshotAt).toEqual(DateTime.makeUnsafe(NOW));
            expect(command.settledAt).toBeUndefined();
          }
          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make("busy:completed"),
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: run(busy.id, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          // Cleanup of the following event marks delivery of the run event before draining.
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            empty.id,
            recent.id,
            busy.id,
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a quiet scheduled check when it completes, not when it is found later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const now = DateTime.makeUnsafe(NOW);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const earlier = appThread("earlier-check", null);
      const quiet = appThread("quiet-check", null);
      const reported = appThread("reported-check", null);
      const marker = appThread("marker", "settled");
      for (const thread of [earlier, quiet, reported, marker]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run = (
        thread: OrchestrationV2AppThread,
        status: "running" | "completed",
      ): OrchestrationV2Run => ({
        id: RunId.make(`run:${thread.id}`),
        threadId: thread.id,
        ordinal: 1,
        providerInstanceId: thread.providerInstanceId,
        modelSelection: thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${thread.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      });
      for (const [thread, status, reply] of [
        [earlier, "completed", ""],
        [quiet, "running", ""],
        [reported, "running", "Host is offline."],
      ] as const) {
        const payload = run(thread, status);
        yield* store.apply({
          type: "run.created",
          id: EventId.make(`created:${payload.id}`),
          threadId: thread.id,
          occurredAt: now,
          payload,
        });
        for (const [id, role, text] of [
          [payload.userMessageId, "user", "Report outages only."],
          [MessageId.make(`reply:${thread.id}`), "assistant", reply],
        ] as const) {
          yield* store.apply({
            type: "message.updated",
            id: EventId.make(`event:${id}`),
            threadId: thread.id,
            occurredAt: now,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id,
              threadId: thread.id,
              runId: payload.id,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              ...(role === "user" ? { scheduledTaskId: ScheduledTaskId.make("task:check") } : {}),
              createdAt: now,
              updatedAt: now,
            },
          });
        }
      }
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([]);
        for (const thread of [reported, quiet]) {
          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make(`completed:${thread.id}`),
            threadId: thread.id,
            occurredAt: now,
            payload: run(thread, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
        }
        // Cleanup of the following event marks delivery of the run events before draining.
        yield* fixture.publishEvent(settledEvent(marker));
        expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
        yield* service.drain;
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          quiet.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("settles a finished subagent whose pinned parent never settles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = { ...appThread("pinned-parent", null), pinnedAt: DateTime.makeUnsafe(NOW) };
      const child = {
        ...appThread("finished-child", null),
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      for (const thread of [parent, child]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const run: OrchestrationV2Run = {
        id: RunId.make(`run:${child.id}`),
        threadId: child.id,
        ordinal: 1,
        providerInstanceId: parent.providerInstanceId,
        modelSelection: parent.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${child.id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "completed",
        requestedAt: DateTime.makeUnsafe(NOW),
        startedAt: DateTime.makeUnsafe(NOW),
        completedAt: DateTime.makeUnsafe(NOW),
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* store.apply({
        type: "run.created",
        id: EventId.make(`created:${run.id}`),
        threadId: child.id,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: run,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "manual parent settlement drains hidden children with automatic settlement disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("manual-parent", null);
        const child = {
          ...appThread("manual-child", null),
          branch: "feature",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("marker", "settled");
        for (const thread of [parent, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(yield* Ref.get(fixture.commands)).toEqual([]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          // Avoid a settings-change sweep: the parent event must trigger the child dispatch.
          yield* Ref.set(fixture.settings, {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          });
          const event = settledEvent({
            ...parent,
            settledOverride: "settled",
            settledAt: DateTime.makeUnsafe(NOW),
          });
          yield* store.apply(event);
          yield* fixture.publishEvent(event);
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: parent.id });
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: child.id,
              snapshotAt: child.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "settles a finished task delegated from a linked environment, which has no parent here",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const delegated: OrchestrationV2AppThread = {
          ...appThread("delegated-here", null),
          branch: "feature",
          delegatedFrom: {
            environmentId: EnvironmentId.make("environment-elsewhere"),
            threadId: ThreadId.make("parent-elsewhere"),
            title: "Parent",
          },
        };
        const ordinary = { ...appThread("ordinary", null), branch: "feature" };
        for (const thread of [delegated, ordinary]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* service.drain;
          expect(yield* Ref.get(fixture.commands)).toEqual([
            expect.objectContaining({
              type: "thread.auto-settle",
              threadId: delegated.id,
              snapshotAt: delegated.updatedAt,
            }),
          ]);
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "coalesces bulk cleanup wakes and still drains children discovered during a sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sweepStarted = yield* Deferred.make<void>();
        const releaseSweep = yield* Deferred.make<void>();
        const childSettled = yield* Deferred.make<void>();
        const parent = appThread("bulk-parent", null);
        const child = {
          ...appThread("bulk-child", null),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent" as const,
          },
        };
        const marker = appThread("bulk-marker", "settled");
        const parents = [
          parent,
          ...Array.from({ length: 233 }, (_, i) => appThread(`bulk-parent-${i}`, null)),
        ];
        for (const thread of [...parents, child, marker]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        let blockNextSweep = false;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            sidebarAutoSettleAfterDays: null,
            sidebarAutoSettleOnMerge: false,
          },
          projections: {
            ...store,
            getSettlementCandidates: (threadId) =>
              Effect.gen(function* () {
                const candidates = yield* store.getSettlementCandidates(threadId);
                if (blockNextSweep) {
                  blockNextSweep = false;
                  yield* Deferred.succeed(sweepStarted, undefined);
                  yield* Deferred.await(releaseSweep);
                }
                return candidates;
              }),
          },
          onDispatch: (command): Effect.Effect<void> =>
            Effect.gen(function* () {
              const thread = yield* store.getThread(command.threadId);
              const event = settledEvent({
                ...thread,
                settledOverride: "settled",
                settledAt: DateTime.makeUnsafe(NOW),
              });
              yield* store.apply(event);
              yield* fixture.publishEvent(event);
              yield* Deferred.succeed(childSettled, undefined);
            }).pipe(Effect.orDie),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* Ref.set(fixture.candidateReads, []);
          blockNextSweep = true;
          yield* fixture.publishEvent(settledEvent(marker));
          yield* Deferred.await(sweepStarted);

          for (const [i, thread] of parents.entries()) {
            const type = (["thread.settled", "thread.archived", "thread.deleted"] as const)[i % 3]!;
            const event: OrchestrationV2DomainEvent = {
              type,
              id: EventId.make(`bulk:${thread.id}`),
              threadId: thread.id,
              occurredAt: DateTime.makeUnsafe(NOW),
              payload: {
                ...thread,
                ...(type === "thread.settled"
                  ? { settledOverride: "settled" as const, settledAt: DateTime.makeUnsafe(NOW) }
                  : type === "thread.archived"
                    ? { archivedAt: DateTime.makeUnsafe(NOW) }
                    : { deletedAt: DateTime.makeUnsafe(NOW) }),
              },
            };
            yield* store.apply(event);
            yield* fixture.publishEvent(event);
          }
          const markDelivery = (id: string) =>
            fixture
              .publishEvent({
                type: "thread.created",
                id: EventId.make(id),
                threadId: marker.id,
                occurredAt: marker.createdAt,
                payload: marker,
              })
              .pipe(
                // The next event is observed only after the previous handler has finished enqueueing.
                Effect.andThen(
                  Queue.take(fixture.observedEvents).pipe(
                    Effect.repeat({ until: (seen) => seen === id }),
                  ),
                ),
              );
          yield* markDelivery("bulk-delivered");
          yield* Deferred.succeed(releaseSweep, undefined);
          yield* Deferred.await(childSettled);
          yield* markDelivery("child-delivered");
          yield* service.drain;

          expect(yield* Ref.get(fixture.candidateReads)).toEqual([undefined, undefined, undefined]);
          expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
            child.id,
          ]);
          expect((yield* store.getThread(child.id)).settledOverride).toBe("settled");
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("looks up a branch in its worktree only while the worktree has .git", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("linked-worktree", {
            branch: "linked",
            worktreePath: "/worktrees/linked",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
          // A folder that outlived its .git makes git fail with not_a_repository.
          makeThread("emptied-worktree", {
            branch: "emptied",
            worktreePath: "/worktrees/emptied",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        existingWorktreePaths: [
          "/worktrees/linked",
          "/worktrees/linked/.git",
          "/worktrees/emptied",
        ],
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        const cwdByBranch = Object.fromEntries(
          (yield* Ref.get(fixture.branchCalls)).map((call) => [call.branch, call.cwd]),
        );
        expect(cwdByBranch).toEqual({
          linked: "/worktrees/linked",
          emptied: "/workspace/project",
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("does not settle a thread whose worktree cannot be checked", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot(
          [
            makeThread("unreadable-worktree", {
              branch: "unreadable",
              worktreePath: "/worktrees/unreadable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
            // A merged linked pull request still needs the branch recheck before settling.
            makeThread("unreadable-linked-worktree", {
              branch: "feature",
              worktreePath: "/worktrees/unreadable-linked",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 41,
                url: "https://example.test/owner/repository/pull/41",
              },
            }),
            makeThread("readable-worktree", {
              branch: "readable",
              worktreePath: "/worktrees/readable",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ],
          [
            {
              ...makeProject(),
              repositoryIdentity: {
                canonicalKey: "example.test/owner/repository",
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: "https://example.test/owner/repository.git",
                },
                provider: SourceControlProviderKind.make("github"),
                owner: "owner",
                name: "repository",
              },
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/readable", "/worktrees/readable/.git"],
        unreadablePaths: ["/worktrees/unreadable/.git", "/worktrees/unreadable-linked/.git"],
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            mergedAt: NOW,
          }),
        branchPullRequest: (input) =>
          input.cwd.startsWith("/worktrees/unreadable")
            ? Effect.die(new Error("git: permission denied"))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          ThreadId.make("readable-worktree"),
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("reevaluates immediately after a pull request merge", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const mergedThreadSettled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "Owner/Repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("slow-periodic-lookup", {
            branch: "another-feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          }),
        ]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergedThreadSettled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a merged thread when its background work ends, during a slow full sweep", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const periodicLookupStarted = yield* Deferred.make<void>();
      const releasePeriodicLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const mergedLink: NonNullable<SettlementShell["pullRequests"]>[number] = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          state: "merged",
          title: "Pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: NOW,
          syncedAt: NOW,
          mergedAt: NOW,
        },
      };
      const waiting = makeThread("waiting-on-subagent", {
        pullRequests: [mergedLink],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const slow = makeThread("slow-periodic-lookup", {
        branch: "another-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([waiting, slow]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
        yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
        yield* Deferred.await(periodicLookupStarted);

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([{ ...waiting, pendingBackgroundTasks: [] }, slow]),
        );
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:background-ended"),
          threadId: waiting.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:waiting"), restartCancelledBackgroundWork: [] },
        });
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [waiting.id],
        );
        yield* Deferred.succeed(releasePeriodicLookup, undefined);
        yield* reactor.drain;
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a stopped thread whose linked PR belongs to another project", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const otherProject = makeProject(ProjectId.make("other-project"), "/workspace/other");
      const waiting = makeThread("linked-to-other-project", {
        linkedPullRequest: {
          projectId: otherProject.id,
          repository: "other/repository",
          number: 42,
          url: "https://example.test/other/repository/pull/42",
        },
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const projects = [makeProject(), otherProject];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([waiting], projects),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            mergedAt: NOW,
          }),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([{ ...waiting, pendingBackgroundTasks: [] }], projects),
        );
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:background-ended"),
          threadId: waiting.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:waiting"), restartCancelledBackgroundWork: [] },
        });
        // The per-thread sweep has started once it reads its candidate.
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [waiting.id],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles a stopped thread while another thread's lookup is slow", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const slowLookupStarted = yield* Deferred.make<void>();
      const releaseSlowLookup = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      const branchLookupCount = yield* Ref.make(0);
      const recent = DateTime.makeUnsafe("2026-08-27T00:00:00.000Z");
      const slow = makeThread("slow-lookup", { branch: "feature", latestUserMessageAt: recent });
      const merged = makeThread("merged", {
        latestUserMessageAt: recent,
        pullRequests: [
          {
            ...persistedLink("open", recent),
            snapshot: {
              state: "merged",
              title: "Pull request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: NOW,
              syncedAt: NOW,
              mergedAt: NOW,
            },
          },
        ],
        pendingBackgroundTasks: [{ taskId: "child", kind: "subagent", description: "Review" }],
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([slow, merged]),
        branchPullRequest: () =>
          Ref.updateAndGet(branchLookupCount, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(slowLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseSlowLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  ),
            ),
          ),
        onDispatch: () => Deferred.succeed(settled, undefined),
      });
      const backgroundEnded = (threadId: ThreadId): OrchestrationV2DomainEvent => ({
        type: "run.background-work-cancelled",
        id: EventId.make(`event:background-ended:${threadId}`),
        threadId,
        occurredAt: DateTime.makeUnsafe(NOW),
        payload: { runId: RunId.make(`run:${threadId}`), restartCancelledBackgroundWork: [] },
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(backgroundEnded(slow.id));
        yield* Deferred.await(slowLookupStarted);
        // More events for the slow thread coalesce into one more pass, not more sweeps.
        for (let index = 0; index < 9; index++) {
          yield* fixture.publishEvent(backgroundEnded(slow.id));
        }

        yield* Ref.set(
          fixture.snapshots,
          makeSnapshot([slow, { ...merged, pendingBackgroundTasks: [] }]),
        );
        yield* fixture.publishEvent(backgroundEnded(merged.id));
        yield* Deferred.await(settled);

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [merged.id],
        );
        yield* Deferred.succeed(releaseSlowLookup, undefined);
        yield* reactor.drain;
        // The startup sweep, the first per-thread sweep, and one coalesced rerun.
        assert.strictEqual(yield* Ref.get(branchLookupCount), 3);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { kind: "an unlinked", linked: false },
    { kind: "a quiet linked", linked: true },
  ])("settles $kind branch thread its agent merged from a shell, past the cache", ({ linked }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("shell-merged", {
        branch: "saved-feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        ...(linked
          ? {
              branchPullRequest: {
                projectId: PROJECT_ID,
                repository: "owner/repository",
                number: 42,
                url: "https://example.test/owner/repository/pull/42",
              },
            }
          : {}),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread]),
        // The host already merged it; only a fresh read sees that past the cached open lookup.
        branchPullRequest: (_input, lookupOptions) =>
          Effect.succeed(makeBranchPullRequest(lookupOptions?.refresh ? "merged" : "open")),
        pullRequestSummary: (input, readOptions) =>
          Effect.succeed({
            ...makePullRequestSummary({
              ...input,
              state: readOptions?.bypassCache ? "merged" : "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
            ...(readOptions?.bypassCache ? { mergedAt: NOW } : {}),
          }),
      });
      const at = DateTime.makeUnsafe(NOW);
      const runId = RunId.make("run:shell-merged");
      const runEnded: OrchestrationV2DomainEvent = {
        type: "run.background-work-cancelled",
        id: EventId.make("event:shell-merged:run-ended"),
        threadId: thread.id,
        occurredAt: at,
        payload: { runId, restartCancelledBackgroundWork: [] },
      };

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(runEnded);
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishEvent({
          type: "turn-item.updated",
          id: EventId.make("event:shell-merged:command"),
          threadId: thread.id,
          runId,
          occurredAt: at,
          payload: {
            id: TurnItemId.make("item:shell-merged:command"),
            threadId: thread.id,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
            type: "command_execution",
            input: "gh pr merge 42 --squash",
          },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [thread.id],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "settles branch threads on a pull request merge without waiting for the next sweep",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const mergedThreadSettled = yield* Deferred.make<void>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: () => Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), []);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedThreadSettled);

          assert.deepStrictEqual(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("branch-thread")],
          );
          assert.deepStrictEqual(yield* Ref.get(fixture.invalidatedCwds), ["/workspace/project"]);
          yield* reactor.drain;
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("reads a quiet open branch pull request every 5 minutes", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("active-branch", {
            branch: "feature",
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            branchPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        // An app merge the host completes later sends only a refresh; reads stay on the minute
        // cadence while the pull request still reads open.
        yield* fixture.publishRefresh;
        for (const expected of [3, 4]) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, expected);
        }
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([
    { when: "after", mergeDuringRead: false },
    { when: "during", mergeDuringRead: true },
  ])(
    "a merge $when a quiet pull request's read, while its thread is not a candidate, rereads it next sweep",
    ({ mergeDuringRead }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const thread = makeThread("busy-branch", {
          branch: "feature",
          latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
          branchPullRequest: {
            projectId: PROJECT_ID,
            repository: "owner/repository",
            number: 42,
            url: "https://example.test/owner/repository/pull/42",
          },
        });
        const readStarted = yield* Deferred.make<void>();
        const releaseRead = yield* Deferred.make<void>();
        if (!mergeDuringRead) yield* Deferred.succeed(releaseRead, undefined);
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([thread]),
          pullRequestSummary: (input) =>
            Deferred.succeed(readStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseRead)),
              Effect.as(
                makePullRequestSummary({
                  ...input,
                  state: "open",
                  updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
                }),
              ),
            ),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* reactor.start();
          yield* Deferred.succeed(fixture.activation, undefined);
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.await(readStarted);
          if (!mergeDuringRead) yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

          yield* Ref.set(fixture.snapshots, makeSnapshot([]));
          yield* fixture.publishMerge;
          yield* Queue.take(fixture.snapshotReads);
          yield* Deferred.succeed(releaseRead, undefined);
          yield* reactor.drain;

          yield* Ref.set(fixture.snapshots, makeSnapshot([thread]));
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
          assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("rereads a branch without a pull request less often the longer its thread idles", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const recent = makeThread("recent-branch", {
        branch: "recent-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 30 * 60 * 1_000),
      });
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const fixture = yield* makeHarness({ snapshot: makeSnapshot([recent, old]) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        for (let minute = 1; minute <= 29; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(yield* branches, ["old-feature", "recent-feature"]);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);

        // Work ending in the thread reads its branch at once.
        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.deepStrictEqual(yield* branches, [
          "old-feature",
          "old-feature",
          "recent-feature",
          "recent-feature",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a sweep looks up a few branches without a pull request, not every one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const threads = Array.from({ length: 10 }, (_, index) =>
        makeThread(`idle-${index}`, {
          branch: `idle-${index}`,
          latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - (index + 10) * 60 * 1_000),
        }),
      );
      const fixture = yield* makeHarness({ snapshot: makeSnapshot(threads) });
      const branches = Ref.get(fixture.branchCalls).pipe(
        Effect.map((calls) => calls.map((call) => call.branch).sort()),
      );

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        // The most recently active first, then the rest in turn, each once.
        assert.deepStrictEqual(yield* branches, ["idle-0", "idle-1", "idle-2", "idle-3"]);
        for (let minute = 1; minute <= 5; minute += 1) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.deepStrictEqual(
          yield* branches,
          threads.map((thread) => thread.branch),
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merged branch PR that cannot settle its thread rereads no git state", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshReads = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("worked-after-merge", {
            branch: "merged-feature",
            latestResumingMessageAt: DateTime.makeUnsafe("2026-08-28T06:00:00.000Z"),
          }),
        ]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          Ref.update(
            freshReads,
            (count) => count + (readsFreshGitState(lookupOptions) ? 1 : 0),
          ).pipe(
            Effect.as({
              ...makeBranchPullRequest("merged"),
              mergedAt: "2026-08-27T00:00:00.000Z",
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
        assert.strictEqual(yield* Ref.get(freshReads), 0);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle threads linked to an unrelated pull request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedThreadSettled = yield* Deferred.make<void>();
      const mergeLookupStarted = yield* Deferred.make<void>();
      const releaseMergeLookup = yield* Deferred.make<void>();
      const lookupCount = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          makeThread("merged-in-app", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 42,
              url: "https://example.test/owner/repository/pull/42",
            },
          }),
          makeThread("unrelated-linked", {
            latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            linkedPullRequest: {
              projectId: PROJECT_ID,
              repository: "owner/repository",
              number: 99,
              url: "https://example.test/owner/repository/pull/99",
            },
          }),
        ]),
        pullRequestSummary: (input) =>
          Ref.updateAndGet(lookupCount, (count) => count + 1).pipe(
            Effect.tap((count) =>
              count === 3 ? Deferred.succeed(mergeLookupStarted, undefined) : Effect.void,
            ),
            Effect.tap((count) => (count === 3 ? Deferred.await(releaseMergeLookup) : Effect.void)),
            Effect.map(() => makePullRequestSummary({ ...input, state: "open" })),
          ),
        onDispatch: () => Deferred.succeed(mergedThreadSettled, undefined),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* fixture.publishMerge;
        yield* Deferred.await(mergeLookupStarted);
        yield* Deferred.await(mergedThreadSettled);
        yield* Deferred.succeed(releaseMergeLookup, undefined);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-in-app")],
        );
        assert.deepStrictEqual(
          (yield* Ref.get(fixture.summaryCalls))
            .map((call) => call.number)
            .toSorted((left, right) => left - right),
          [42, 99, 99],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle a local thread on the branch of another thread's PR", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const mergedLink = {
        ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")),
        snapshot: {
          ...persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z")).snapshot!,
          state: "merged" as const,
          mergedAt: NOW,
        },
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: cachedSibling.branchPullRequest,
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling, legacyOwner, cachedSibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("reviewing or linking a branch's pull request elsewhere leaves it to the branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const open = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const merged = {
        ...open,
        source: "agent" as const,
        snapshot: { ...open.snapshot!, state: "merged" as const, mergedAt: NOW },
      };
      const recent = {
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      };
      const worker = makeThread("branch-worker", { branch: "feature", ...recent });
      const cachedWorker = makeThread("cached-worker", {
        branch: "feature",
        ...recent,
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const review = makeThread("review", { pullRequests: [{ ...merged, reviewTarget: true }] });
      const planning = makeThread("planning", { pullRequests: [merged] });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([worker, cachedWorker, review, planning]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
        pullRequestSummary: (input) =>
          Effect.succeed({
            ...makePullRequestSummary({ ...input, state: "merged" }),
            mergedAt: NOW,
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([cachedWorker.id, review.id, worker.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("an archived thread's pull request does not settle a local thread on its branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const link = persistedLink("open", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const owner = makeThread("archived-owner", {
        branch: "feature",
        archivedAt: DateTime.makeUnsafe("2026-08-29T00:00:00.000Z"),
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, state: "merged", mergedAt: NOW } },
        ],
      });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, sibling]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(yield* Ref.get(fixture.commands)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect(
    "keeps a thread whose reused branch has a new open pull request in its project's repository",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const identity = (owner: string) => ({
          canonicalKey: `example.test/${owner}/repository`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://example.test/${owner}/repository.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner,
          name: "repository",
        });
        const project = (id: ProjectId, workspaceRoot: string): OrchestrationProjectShell => ({
          ...makeProject(id, workspaceRoot),
          repositoryIdentity: null,
        });
        const sameProject = project(PROJECT_ID, "/workspace/same");
        const otherProject = project(ProjectId.make("other-project"), "/workspace/other");
        const unknownProject = project(ProjectId.make("unknown-project"), "/workspace/unknown");
        const reusedThread = (id: string, projectId: ProjectId, repository: string) =>
          makeThread(id, {
            projectId,
            branch: "feature",
            branchPullRequest: {
              projectId,
              repository,
              number: 41,
              url: `https://example.test/${repository}/pull/41`,
            },
          });
        const sameThread = reusedThread("reused-same-repo", sameProject.id, "owner/repository");
        const otherThread = reusedThread("reused-other-repo", otherProject.id, "other/repository");
        const unknownThread = reusedThread(
          "reused-unknown-repo",
          unknownProject.id,
          "unknown/repository",
        );
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(
            [sameThread, otherThread, unknownThread],
            [sameProject, otherProject, unknownProject],
          ),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          pullRequestSummary: (input) =>
            Effect.succeed({
              ...makePullRequestSummary({ ...input, state: "merged" }),
              mergedAt: NOW,
            }),
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("open")),
          resolveRepositoryIdentity: (cwd, options) => {
            if (options?.refresh !== true) {
              return Effect.succeed(cwd === sameProject.workspaceRoot ? identity("other") : null);
            }
            if (cwd === sameProject.workspaceRoot) return Effect.succeed(identity("owner"));
            if (cwd === otherProject.workspaceRoot) return Effect.succeed(identity("other"));
            return Effect.succeed(null);
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([otherThread.id]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips settlement actions for a thread %s before the event ran",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const current =
          state === "re-engaged"
            ? { ...settled, settledOverride: "active" as const }
            : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [current, marker],
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("runs the settle script in the thread's own worktree", () =>
    Effect.gen(function* () {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(JSON.stringify(message));
      });
      const shared = appThread("shared-checkout-thread", "settled");
      const missing = appThread("removed-worktree-thread", "settled", "/worktrees/removed");
      const worktree = appThread("worktree-thread", "settled", "/worktrees/thread");
      const scriptless = makeProject(ProjectId.make("scriptless-project"));
      const missingScriptless = {
        ...appThread("removed-worktree-scriptless-thread", "settled", "/worktrees/scriptless"),
        projectId: scriptless.id,
      };
      const teardown = {
        id: "teardown",
        name: "Teardown",
        command: "docker compose down",
        icon: "configure",
        runOnWorktreeCreate: false,
        runOnSettle: true,
      } as const;
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([], [{ ...makeProject(), scripts: [teardown] }, scriptless]),
        currentThreads: [shared, missing, missingScriptless, worktree],
        existingWorktreePaths: ["/worktrees/thread"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(missing));
        yield* fixture.publishEvent(settledEvent(missingScriptless));
        yield* fixture.publishEvent(settledEvent(worktree));
        const run = yield* Queue.take(fixture.scriptRuns);
        assert.strictEqual(run.threadId, worktree.id);
        assert.strictEqual(run.worktreePath, "/worktrees/thread");
        assert.strictEqual(run.trigger, "settle");
        // A removed worktree skips a configured settle script; the log is its only trace.
        assert.strictEqual(warnings.length, 1);
        assert.include(warnings[0], missing.id);
        assert.include(warnings[0], "/worktrees/removed");
      }).pipe(
        Effect.provide(
          fixture.layer.pipe(
            Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
          ),
        ),
      );
    }),
  );

  it.effect("holds a shared worktree's settle script until its last open thread settles", () =>
    Effect.gen(function* () {
      const first = appThread("first-in-shared", "settled", "/worktrees/shared");
      const open = appThread("second-in-shared", "active", "/worktrees/shared");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads = [first, open, marker];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/shared", "/worktrees/marker"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(first));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);

        const second = { ...open, settledOverride: "settled" as const, settledAt: first.settledAt };
        currentThreads[1] = second;
        yield* fixture.publishEvent(settledEvent(second));
        assert.strictEqual(
          (yield* Queue.take(fixture.scriptRuns)).worktreePath,
          "/worktrees/shared",
        );
        yield* service.drain;
        assert.isTrue(Option.isNone(yield* Queue.poll(fixture.scriptRuns)));
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("holds a settle script while a damaged thread may use its worktree", () =>
    Effect.gen(function* () {
      const settled = appThread("settled-beside-damaged", "settled", "/worktrees/damaged");
      const other = appThread("other-thread", "active", "/worktrees/other");
      const damagedThreadIds = new Set([ThreadId.make("damaged-thread")]);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [settled, other],
        existingWorktreePaths: ["/worktrees/damaged"],
        damagedThreadIds,
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(settled));
        yield* service.drain;
        assert.isTrue(Option.isNone(yield* Queue.poll(fixture.scriptRuns)));

        // Repaired, moved or deleted: the next thread change checks the held script again.
        damagedThreadIds.clear();
        yield* fixture.publishEvent({
          id: EventId.make("event:other-thread:renamed"),
          type: "thread.metadata-updated",
          threadId: other.id,
          occurredAt: other.createdAt,
          payload: other,
        });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, settled.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each([true, false])(
    "a sibling waiting on a shared settle script's write (written: %s) runs once at most",
    (written) =>
      Effect.gen(function* () {
        const first = appThread("first-in-shared", "settled", "/worktrees/shared");
        const sibling = appThread("second-in-shared", "settled", "/worktrees/shared");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const commandWritten = yield* Deferred.make<boolean>();
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [first, sibling, marker],
          existingWorktreePaths: ["/worktrees/shared", "/worktrees/marker"],
          onScriptRun: (input) =>
            Effect.succeed({
              status: "started",
              scriptId: "clean",
              scriptName: "Clean",
              scriptCommand: "clean",
              terminalId: `settle-${input.threadId}`,
              cwd: input.worktreePath,
              async: true,
              ...(input.threadId === first.id
                ? { commandWritten: Deferred.await(commandWritten) }
                : {}),
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(first));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, first.id);
          // The first run claims the sibling, which waits for its write instead of running.
          yield* fixture.publishEvent(settledEvent(sibling));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);

          yield* Deferred.succeed(commandWritten, written);
          if (!written) {
            assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, sibling.id);
          }
          yield* service.drain;
          assert.isTrue(Option.isNone(yield* Queue.poll(fixture.scriptRuns)));
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect.each([
    ["untouched", true],
    ["reopened", false],
    ["settled again", false],
    ["deleted", false],
    ["moved and moved back", false],
    ["joined by another thread", false],
  ] as const)(
    "a settle script whose thread is %s while its shell starts may run: %s",
    ([change, allowed]) =>
      Effect.gen(function* () {
        const settled = appThread("slow-shell-thread", "settled", "/worktrees/slow");
        const currentThreads = [settled];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/slow"],
          onScriptRun: (input) =>
            Effect.succeed({
              status: "started",
              scriptId: "clean",
              scriptName: "Clean",
              scriptCommand: "clean",
              terminalId: `settle-${input.threadId}`,
              cwd: input.worktreePath,
              async: true,
              commandWritten: Effect.never,
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          const run = yield* Queue.take(fixture.scriptRuns);
          assert.isDefined(run.canWriteCommand);

          if (change === "reopened") {
            currentThreads[0] = { ...settled, settledOverride: "active", settledAt: null };
          } else if (change === "settled again") {
            currentThreads[0] = {
              ...settled,
              settledAt: DateTime.makeUnsafe(Date.parse(NOW) + 1_000),
            };
          } else if (change === "deleted") {
            currentThreads[0] = { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
          } else if (change === "moved and moved back") {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`DELETE FROM pending_settle_scripts WHERE thread_id = ${settled.id}`;
          } else if (change === "joined by another thread") {
            currentThreads.push(appThread("new-worker", "active", "/worktrees/slow"));
          }
          assert.strictEqual(yield* run.canWriteCommand!, allowed);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("gives up on a settle shell that never gets ready, then runs the next script", () =>
    Effect.gen(function* () {
      const stuck = appThread("stuck-shell-thread", "settled", "/worktrees/stuck");
      const next = appThread("next-thread", "settled", "/worktrees/next");
      const closed = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [stuck, next],
        existingWorktreePaths: ["/worktrees/stuck", "/worktrees/next"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            ...(input.threadId === stuck.id
              ? {
                  commandWritten: Effect.never,
                  completion: Effect.never.pipe(
                    Effect.onInterrupt(() => Deferred.succeed(closed, undefined)),
                  ),
                }
              : {}),
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(stuck));
        const run = yield* Queue.take(fixture.scriptRuns);
        yield* fixture.publishEvent(settledEvent(next));
        yield* TestClock.adjust("1 hour");
        yield* Deferred.await(closed);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, next.id);
        // The late shell is refused, and a restart does not start it again.
        assert.isFalse(yield* run.canWriteCommand!);
        assert.isFalse(yield* pending.isPersisted(stuck.id));
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("holds a parent's settle script while a fork in its worktree is open", () =>
    Effect.gen(function* () {
      const parent = appThread("fork-parent", "settled", "/worktrees/shared");
      const fork = {
        ...appThread("fork-child", "active", "/worktrees/shared"),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "fork" as const,
          rootThreadId: parent.id,
        },
      };
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads = [parent, fork, marker];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/shared", "/worktrees/marker"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(parent));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);

        const settledFork = {
          ...fork,
          settledOverride: "settled" as const,
          settledAt: parent.settledAt,
        };
        currentThreads[1] = settledFork;
        yield* fixture.publishEvent(settledEvent(settledFork));
        assert.strictEqual(
          (yield* Queue.take(fixture.scriptRuns)).worktreePath,
          "/worktrees/shared",
        );
        yield* service.drain;
        assert.isTrue(Option.isNone(yield* Queue.poll(fixture.scriptRuns)));
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each(["re-engaged", "deleted"] as const)(
    "skips the settle script for a thread %s while its shells close",
    (state) =>
      Effect.gen(function* () {
        const settled = appThread("stale-thread", "settled", "/worktrees/stale");
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const currentThreads = [settled, marker];
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads,
          existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
          onCloseIdle: () =>
            Effect.sync(() => {
              currentThreads[0] =
                state === "re-engaged"
                  ? { ...settled, settledOverride: "active" }
                  : { ...settled, deletedAt: DateTime.makeUnsafe(NOW) };
            }),
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(settled));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("skips the settle script for a thread re-engaged during the worktree check", () =>
    Effect.gen(function* () {
      const settled = appThread("stale-thread", "settled", "/worktrees/stale");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads = [settled, marker];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
        onExists: (path) =>
          Effect.sync(() => {
            if (path === "/worktrees/stale") {
              currentThreads[0] = { ...settled, settledOverride: "active" };
            }
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(settled));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("skips the settle script for a subagent in its parent's worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", "settled", "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = subagent("subagent-shared", "/worktrees/parent");
      const own = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, own],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // Events run in order, so the first run belongs to the second event
        // only if the shared-worktree child was skipped. Both still close.
        yield* fixture.publishEvent(settledEvent(shared));
        yield* fixture.publishEvent(settledEvent(own));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: shared.id });
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: own.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("skips the settle script for a fork or side chat in its source's worktree", () =>
    Effect.gen(function* () {
      const source = appThread("fork-source", "active", "/worktrees/source");
      const child = (id: string, worktreePath: string, sideChat: boolean) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: source.id,
          relationshipToParent: "fork" as const,
          rootThreadId: source.id,
          ...(sideChat ? { sideChat: true } : {}),
        },
      });
      const fork = child("fork-shared", "/worktrees/source", false);
      const sideChat = child("side-chat-shared", "/worktrees/source", true);
      const own = child("fork-own", "/worktrees/own", false);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [source, fork, sideChat, own],
        existingWorktreePaths: ["/worktrees/source", "/worktrees/own"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        // The worktree belongs to the source, so only the fork with its own worktree runs it.
        yield* fixture.publishEvent(settledEvent(fork));
        yield* fixture.publishEvent(settledEvent(sideChat));
        yield* fixture.publishEvent(settledEvent(own));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, own.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect.each(["deletedAt", "archivedAt"] as const)(
    "runs a fork's settle script when its source left the shared worktree (%s)",
    (left) =>
      Effect.gen(function* () {
        const source = {
          ...appThread("fork-source", null, "/worktrees/source"),
          [left]: DateTime.makeUnsafe(NOW),
        };
        const fork = {
          ...appThread("fork-shared", "settled", "/worktrees/source"),
          lineage: {
            parentThreadId: source.id,
            relationshipToParent: "fork" as const,
            rootThreadId: source.id,
          },
        };
        const marker = appThread("marker-thread", "settled", "/worktrees/marker");
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          currentThreads: [source, fork, marker],
          existingWorktreePaths: ["/worktrees/source", "/worktrees/marker"],
        });

        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          yield* fixture.publishEvent(settledEvent(fork));
          yield* fixture.publishEvent(settledEvent(marker));
          assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, fork.id);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("waits for an open subagent whose parent was archived unsettled", () =>
    Effect.gen(function* () {
      const parent = {
        ...appThread("archived-parent", null, "/worktrees/shared"),
        archivedAt: DateTime.makeUnsafe(NOW),
      };
      const subagent = {
        ...appThread("open-subagent", null, "/worktrees/shared"),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      };
      const other = appThread("other-thread", "settled", "/worktrees/shared");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const currentThreads = [parent, subagent, other, marker];
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads,
        existingWorktreePaths: ["/worktrees/shared", "/worktrees/marker"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
          }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(other));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);

        const settled = {
          ...subagent,
          settledOverride: "settled" as const,
          settledAt: other.settledAt,
        };
        currentThreads[1] = settled;
        yield* fixture.publishEvent(settledEvent(settled));
        assert.strictEqual(
          (yield* Queue.take(fixture.scriptRuns)).worktreePath,
          "/worktrees/shared",
        );
        yield* service.drain;
        assert.isTrue(Option.isNone(yield* Queue.poll(fixture.scriptRuns)));
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs the settle script once when a settlement is re-emitted", () =>
    Effect.gen(function* () {
      const repeated = appThread("repeated-thread", "settled", "/worktrees/repeated");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [repeated, marker],
        existingWorktreePaths: ["/worktrees/repeated", "/worktrees/marker"],
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(repeated));
        yield* fixture.publishEvent(settledEvent(repeated));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, repeated.id);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs one settle script at a time", () =>
    Effect.gen(function* () {
      const first = appThread("first-thread", "settled", "/worktrees/first");
      const second = appThread("second-thread", "settled", "/worktrees/second");
      const marker = appThread("marker-thread", "settled");
      const firstFinished = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [first, second, marker],
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second"],
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "clean",
            scriptName: "Clean",
            scriptCommand: "clean",
            terminalId: `settle-${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: (input.threadId === first.id
              ? Deferred.await(firstFinished)
              : Effect.void
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          } as const),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(first));
        yield* fixture.publishEvent(settledEvent(second));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, first.id);
        // Events run in order, so the second thread's settlement was handled before the marker's.
        for (const thread of [first, second, marker]) {
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: thread.id });
        }
        // A long first script keeps the slot, and storage cleanup still sees the queued thread.
        yield* TestClock.adjust("4 minutes");
        assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        assert.isTrue(pending.has(second.id));
        // A script that never finishes stops holding back the queue after five minutes.
        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, second.id);
        yield* Deferred.succeed(firstFinished, undefined);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs teardown after a restart during settlement terminal cleanup", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const thread = appThread("settled-during-shutdown", "settled", "/worktrees/thread");
      yield* projections.apply({
        type: "thread.created",
        id: EventId.make(`create:${thread.id}`),
        threadId: thread.id,
        occurredAt: thread.createdAt,
        payload: { ...thread, settledOverride: null, settledAt: null },
      });
      const resourceRunning = yield* Ref.make(true);
      const project = {
        ...makeProject(),
        scripts: [
          {
            id: "teardown",
            name: "Teardown",
            command: "node teardown.cjs",
            icon: "configure",
            runOnWorktreeCreate: false,
            runOnSettle: true,
          },
        ],
      } as const;
      const options = {
        projections,
        snapshot: makeSnapshot([], [project]),
        existingWorktreePaths: ["/worktrees/thread"],
        onScriptRun: () => Ref.set(resourceRunning, false),
      } satisfies HarnessOptions;
      const beforeRestart = yield* makeHarness({ ...options, onCloseIdle: () => Effect.never });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, beforeRestart.activation, beforeRestart.snapshotReads);
        const event = settledEvent(thread);
        yield* projections.apply(event);
        yield* beforeRestart.publishEvent(event);
        yield* Queue.take(beforeRestart.closedIdle);
        assert.deepStrictEqual(yield* Queue.clear(beforeRestart.scriptRuns), []);
      }).pipe(Effect.provide(beforeRestart.layer), Effect.scoped);

      const afterRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, afterRestart.activation, afterRestart.snapshotReads);
        yield* TestClock.adjust("0 seconds");
        assert.equal((yield* projections.getThread(thread.id)).settledOverride, "settled");
        assert.isFalse(yield* Ref.get(resourceRunning));
        assert.deepStrictEqual(
          (yield* Queue.clear(afterRestart.scriptRuns)).map((run) => [
            run.threadId,
            run.worktreePath,
          ]),
          [[thread.id, "/worktrees/thread"]],
        );
      }).pipe(Effect.provide(afterRestart.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("runs a queued teardown after the server restarts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const first = appThread("first-teardown", "settled", "/worktrees/first");
      const second = appThread("second-teardown", "settled", "/worktrees/second");
      const marker = appThread("settlement-marker", "settled");
      // Created already settled, as an imported agent session is, so it never queued a script.
      const imported = appThread("imported-session", "settled", "/worktrees/imported");
      for (const thread of [first, second, marker, imported]) {
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`create:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload:
            thread === imported ? thread : { ...thread, settledOverride: null, settledAt: null },
        });
      }
      const finishFirst = yield* Deferred.make<void>();
      const resourceRunning = yield* Ref.make(true);
      const options = {
        snapshot: makeSnapshot(
          [],
          [
            {
              ...makeProject(),
              scripts: [
                {
                  id: "teardown",
                  name: "Teardown",
                  command: "node teardown.cjs",
                  icon: "configure",
                  runOnWorktreeCreate: false,
                  runOnSettle: true,
                },
              ],
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second", "/worktrees/imported"],
        projections,
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "teardown",
            scriptName: "Teardown",
            scriptCommand: "node teardown.cjs",
            terminalId: `teardown:${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: (input.threadId === first.id
              ? Deferred.await(finishFirst)
              : Ref.set(resourceRunning, false)
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
      } satisfies HarnessOptions;
      const beforeRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, beforeRestart.activation, beforeRestart.snapshotReads);
        for (const thread of [first, second, marker]) {
          const event = settledEvent(thread);
          yield* projections.apply(event);
          yield* beforeRestart.publishEvent(event);
        }
        for (const thread of [first, second, marker]) {
          assert.equal((yield* Queue.take(beforeRestart.closedIdle)).threadId, thread.id);
        }
        assert.equal((yield* Queue.take(beforeRestart.scriptRuns)).threadId, first.id);
        assert.isTrue((yield* PendingSettleScripts.PendingSettleScripts).has(second.id));
      }).pipe(Effect.provide(beforeRestart.layer), Effect.scoped);
      yield* Deferred.succeed(finishFirst, undefined);

      const afterRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, afterRestart.activation, afterRestart.snapshotReads);
        yield* TestClock.adjust("0 seconds");
        assert.equal((yield* projections.getThread(second.id)).settledOverride, "settled");
        assert.isFalse(yield* Ref.get(resourceRunning));
        assert.deepEqual(
          (yield* Queue.takeAll(afterRestart.scriptRuns)).map((run) => run.threadId),
          [second.id],
        );
      }).pipe(Effect.provide(afterRestart.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("releases a settle script that fails to start", () =>
    Effect.gen(function* () {
      const failing = appThread("failing-start-thread", "settled", "/worktrees/failing");
      const next = appThread("next-thread", "settled", "/worktrees/next");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [failing, next],
        existingWorktreePaths: ["/worktrees/failing", "/worktrees/next"],
        onScriptRun: (input) =>
          input.threadId === failing.id ? Effect.die(new Error("unsupported shell")) : Effect.void,
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(failing));
        yield* fixture.publishEvent(settledEvent(next));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, failing.id);
        // Scripts run one at a time, so the failed one is handled once the next one starts.
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, next.id);
        assert.isFalse(pending.has(failing.id));
        assert.deepEqual(
          (yield* Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
            Effect.provide(PendingSettleScripts.layer),
          )).unstarted
            .map((script) => script.threadId)
            .filter((id) => id === failing.id),
          [],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("retries the settle script on a re-emitted settlement after a failed start", () =>
    Effect.gen(function* () {
      const thread = appThread("failed-start-thread", "settled", "/worktrees/failed-start");
      const starts = yield* Ref.make(0);
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [thread],
        existingWorktreePaths: ["/worktrees/failed-start"],
        onScriptRun: () =>
          Ref.updateAndGet(starts, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1 ? Effect.die(new Error("terminal failed to open")) : Effect.void,
            ),
          ),
      });

      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(thread));
        yield* fixture.publishEvent(settledEvent(thread));
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, thread.id);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, thread.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
});

describe("isSnoozed", () => {
  const snoozed = { snoozedAt: at(-2 * DAY_MS), snoozedUntil: at(DAY_MS) };
  it("defers existing input while new questions and approvals wake the thread", () => {
    const request = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozed.snoozedAt,
    };
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, createdAt: at(-DAY_MS) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...request, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: request }),
        NOW_MS,
      ),
    ).toBe(false);
  });
  it("keeps a run completed after snoozing parked until the timer or a merge", () => {
    const thread = shell({
      ...snoozed,
      status: "completed",
      latestRunRequestedAt: at(-2 * DAY_MS + 1),
      latestRunStartedAt: at(-DAY_MS - 1),
      latestRunCompletedAt: at(-DAY_MS),
    });

    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-1)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: 0,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.isSnoozed(thread, NOW_MS)).toBe(true);
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-DAY_MS));
    const reopened = { ...thread, settledOverride: "active" as const };
    expect(ThreadSettlementService.resolveAutoSettlementAt({ ...input, thread: reopened })).toEqual(
      at(-DAY_MS),
    );
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: reopened,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * DAY_MS)) },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, pullRequest: null }),
    ).toBeNull();
  });
});

describe("worktreeUsedByOtherThread", () => {
  it("waits for the last open thread in the worktree, not for children of a thread there", () => {
    const settling = ThreadId.make("thread-1");
    const sibling = (id: string, overrides: Partial<SettlementShell> = {}) =>
      shell({ id: ThreadId.make(id), ...overrides });
    const childOf = (parentThreadId: ThreadId) =>
      sibling("child", {
        lineage: { rootThreadId: parentThreadId, parentThreadId, relationshipToParent: "subagent" },
      });
    const used = (
      others: ReadonlyArray<SettlementShell>,
      archivedThreads: ReadonlyArray<SettlementShell> = [],
    ) =>
      ThreadSettlementService.worktreeUsedByOtherThread(settling, {
        threads: [shell(), ...others],
        archivedThreads,
      });

    expect(used([sibling("open")])).toBe(true);
    expect(used([sibling("settled", { settledOverride: "settled" })])).toBe(false);
    expect(used([childOf(settling)])).toBe(false);
    expect(
      used([
        sibling("fork", {
          lineage: {
            rootThreadId: settling,
            parentThreadId: settling,
            relationshipToParent: "fork",
          },
        }),
      ]),
    ).toBe(true);
    const archivedParent = sibling("archived-parent", {
      archivedAt: at(-1),
      settledOverride: "settled",
    });
    expect(used([childOf(archivedParent.id)], [archivedParent])).toBe(false);
    const unsettledParent = { ...archivedParent, settledOverride: null };
    expect(used([childOf(unsettledParent.id)], [unsettledParent])).toBe(true);
  });
});
