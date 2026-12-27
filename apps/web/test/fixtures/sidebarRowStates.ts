import {
  CommandId,
  IssueTrackerKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { PROJECT_ID, threadWithHistory, type FakeThread } from "../fakeEnvironment";

const at = (iso: string) => DateTime.makeUnsafe(iso);
/** Freeze the clock here, so every age and duration on the rows is the same on each run. */
export const SIDEBAR_ROW_STATES_NOW = "2026-03-18T10:00:00.000Z";
const RAN = at("2026-03-18T09:40:00.000Z");
const DONE = at("2026-03-18T09:50:00.000Z");
const SEEN = at("2026-03-18T09:55:00.000Z");
const UNSEEN = at("2026-03-18T09:30:00.000Z");

const pullRequest = (number: number, state: "open" | "merged" | "closed") => ({
  host: "git.example",
  repository: "example/app",
  number,
  url: `https://git.example/example/app/pull/${number}`,
  source: "manual" as const,
  linkedAt: "2026-03-18T09:00:00.000Z",
  snapshot: {
    state,
    title: "Example change",
    headBranch: "feature/example",
    baseBranch: "main",
    isDraft: false,
    updatedAt: "2026-03-18T09:00:00.000Z",
    syncedAt: "2026-03-18T09:00:00.000Z",
  },
  stack: null,
});
const issue = (key: string) => ({
  tracker: IssueTrackerKind.make("linear"),
  host: "linear.app",
  scope: "example",
  key,
  projectId: PROJECT_ID,
  url: `https://linear.app/example/issue/${key}`,
  source: "manual" as const,
  linkedAt: "2026-03-18T09:00:00.000Z",
  displayKey: key,
  title: "Login redirect loops",
});

function state(
  name: string,
  title: string,
  shell: Partial<OrchestrationV2ThreadShell>,
): FakeThread {
  const thread = threadWithHistory(name, 1);
  return {
    ...thread,
    title,
    shell: {
      latestRunStartedAt: RAN,
      latestRunCompletedAt: DONE,
      latestUserMessageAt: RAN,
      updatedAt: DONE,
      lastVisitedAt: SEEN,
      ...shell,
    },
  };
}
const running = (name: string) => ({
  status: "running" as const,
  latestRunId: RunId.make(`${name}-run-0`),
  activeRunId: RunId.make(`${name}-run-0`),
  latestRunCompletedAt: null,
  activityRunStartedAt: RAN,
});
const request = (name: string, kind: "user_input" | "command") => ({
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make(`${name}-request`),
    kind,
    createdAt: RAN,
  } as OrchestrationV2ThreadShell["pendingRuntimeRequest"],
});

/** A thread for every mark, color, badge and control a sidebar row can show. */
export const SIDEBAR_ROW_STATES: ReadonlyArray<FakeThread> = [
  state("pinned", "Pinned with links", {
    ...running("pinned"),
    pinnedAt: RAN,
    branch: "feature/example",
    worktreePath: "/workspace/.t3/worktrees/render/example",
    pullRequests: [pullRequest(41, "open")],
    issues: [issue("APP-12"), issue("APP-13")],
  }),
  state("input", "Waits on an answer", { ...running("input"), ...request("input", "user_input") }),
  state("approval", "Waits on approval", {
    ...running("approval"),
    ...request("approval", "command"),
  }),
  state("guest", "A guest wrote", { pendingGuestMessageCount: 1 }),
  state("failed", "Failed run", { status: "failed", lastError: "No", lastVisitedAt: UNSEEN }),
  state("limited", "Usage limit", {
    status: "failed",
    lastError: "Limit",
    lastErrorClass: "usage_limit",
    lastVisitedAt: UNSEEN,
  }),
  state("done", "Finished unseen", {
    lastVisitedAt: UNSEEN,
    pullRequests: [pullRequest(40, "merged")],
  }),
  state("subagents", "Waits on subagents", {
    pendingBackgroundTasks: [
      { taskId: "task-1", kind: "subagent" },
      { taskId: "task-2", kind: "subagent" },
    ] as unknown as NonNullable<OrchestrationV2ThreadShell["pendingBackgroundTasks"]>,
  }),
  { ...threadWithHistory("woke", 1), title: "Woke from snooze", woke: true },
  state("naming", "Naming this", {
    titleRegeneration: { requestId: CommandId.make("naming"), startedAt: RAN },
  }),
  state("terminal", "Runs a terminal", {}),
  state("draft", "Has an unsent draft", {}),
  state("pressure", "Uses the most memory", {}),
  state("handoff", "Handed to another agent", {
    providerInstanceHistory: [
      ProviderInstanceId.make("claudeAgent"),
      ProviderInstanceId.make("codex"),
    ],
  }),
  state("claude", "Runs on another agent", {
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    },
  }),
  state("long", `A ${"very ".repeat(14)}long title with everything beside it`, {
    branch: "feature/a-branch-name-too-long-for-the-sidebar-to-show",
    worktreePath: "/workspace/.t3/worktrees/render/long",
    pullRequests: [pullRequest(18642, "closed")],
    issues: [issue("ABCDEFG-12345")],
  }),
  state("plain", "Plain", {}),
  state("member-a", "Group member a", {
    group: { id: "group-1", name: "Batch" } as OrchestrationV2ThreadShell["group"],
    pullRequests: [pullRequest(42, "open")],
  }),
  state("member-b", "Group member b", {
    group: { id: "group-1", name: "Batch" } as OrchestrationV2ThreadShell["group"],
    issues: [issue("APP-14")],
  }),
  state("snoozed", "Snoozed", {
    snoozedAt: DONE,
    snoozedUntil: at("2026-03-19T09:00:00.000Z"),
  }),
  state("settled", "Settled with links", {
    settledOverride: "settled",
    settledAt: DONE,
    pullRequests: [pullRequest(39, "merged")],
    issues: [issue("APP-15")],
  }),
];
