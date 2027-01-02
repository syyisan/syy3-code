import {
  EnvironmentId,
  ProjectId,
  DEFAULT_SERVER_SETTINGS,
  type ServerConfig,
  ProviderInstanceId,
  ScheduledTaskId,
  type ScheduledTask,
  ThreadId,
} from "@t3tools/contracts";
import {
  cannotInheritWebhookSettings,
  parseWebhookFilterDrafts,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope, type SettingsScopeSearch } from "./settingsScope";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import {
  changeDraftProject,
  scheduledTaskDefaultModel,
  defaultScheduledTaskProjectId,
  matchesScheduledTaskScope,
  rebaseTaskDraft,
  scheduleFromDraft,
  scheduleLabel,
  taskToDraft,
  unbindDraftFromThread,
  usageLimitRetryLabel,
} from "./scheduledTasksSettings.logic";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "syy3code",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    allRemoteMembersAreWsl: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const sameIdElsewhere = member("first", serverId);
const groups = [group("t3code", [first, second, third]), group("other", [other, sameIdElsewhere])];
const tasks = [first, second, third, other, sameIdElsewhere].map((project, index) => ({
  id: `task-${index}`,
  environmentId: project.environmentId,
  projectId: project.id,
}));

describe("scheduled task settings scope", () => {
  it.each<{ search: SettingsScopeSearch; expected: string[] }>([
    { search: {}, expected: ["task-0", "task-1", "task-2", "task-3", "task-4"] },
    { search: { machine: laptopId }, expected: ["task-0", "task-1"] },
    { search: { project: "t3code" }, expected: ["task-0", "task-1", "task-2"] },
    { search: { project: "t3code", machine: serverId }, expected: ["task-2"] },
    { search: { project: "t3code", checkout: second.physicalProjectKey }, expected: ["task-1"] },
    { search: { project: "missing" }, expected: [] },
    { search: { machine: "removed" }, expected: [] },
    { search: { project: "t3code", checkout: "removed" }, expected: [] },
    { search: { project: "other", machine: laptopId }, expected: [] },
  ])("lists only matching tasks for $search", ({ search, expected }) => {
    const scope = resolveSettingsScope(search, groups, environments);
    expect(
      tasks
        .filter((task) => matchesScheduledTaskScope(scope, task.environmentId, task.projectId))
        .map((task) => task.id),
    ).toEqual(expected);
  });

  it("defaults a new task to a pinned open project, and to an archived one only when scoped to it", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const project = (id: string, pinnedAt: string | null, archivedAt: string | null) => ({
      id: ProjectId.make(id),
      pinnedAt,
      archivedAt,
    });
    const all = resolveSettingsScope({}, groups, environments);
    const scoped = resolveSettingsScope({ project: "t3code" }, groups, environments);
    expect(
      defaultScheduledTaskProjectId([project("a", null, null), project("b", at, null)], all),
    ).toBe("b");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], all)).toBe("");
    expect(defaultScheduledTaskProjectId([project("x", null, at)], scoped)).toBe("x");
  });

  it("keeps tasks with removed projects manageable at environment scope", () => {
    const removedProject = ProjectId.make("removed");
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({}, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(true);
    expect(
      matchesScheduledTaskScope(
        resolveSettingsScope({ project: "t3code" }, groups, environments),
        laptopId,
        removedProject,
      ),
    ).toBe(false);
  });
});

const legacyTask: ScheduledTask = {
  id: ScheduledTaskId.make("legacy-task"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  sendMode: "queue",
  workspaceStrategy: { type: "worktree", baseRef: "release" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

describe("editing scheduled task branch settings", () => {
  it("keeps an omitted origin flag on the local base branch", () => {
    const draft = taskToDraft(legacyTask);
    expect(draft.baseRef).toBe("release");
    expect(draft.startFromOrigin).toBe(false);
  });

  it("leaves the base automatic when a task without a worktree switches to one", () => {
    const draft = taskToDraft({ ...legacyTask, workspaceStrategy: { type: "root" } });
    expect(draft.baseRef).toBe("");
  });

  it("clears the old project's base branch and checkout when the project changes", () => {
    const worktree = taskToDraft(legacyTask);
    expect(changeDraftProject(worktree, legacyTask.projectId)).toBe(worktree);
    expect(changeDraftProject(worktree, "other")).toMatchObject({
      projectId: "other",
      workspaceMode: "worktree",
      baseRef: "",
    });
    const checkout = taskToDraft({
      ...legacyTask,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/work/project" },
    });
    expect(changeDraftProject(checkout, "other").existingWorktreePath).toBe("");
  });
});

describe("fixed-time scheduled tasks", () => {
  it("restores the saved thread and checkout when the project changes back", () => {
    const task: ScheduledTask = {
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      threadMode: "continue",
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/repos/checkout" },
    };
    const moved = changeDraftProject(taskToDraft(task), "project:other", task);
    expect(moved.threadId).toBe("");
    const restored = changeDraftProject(moved, task.projectId, task);
    expect(restored.threadId).toBe("thread:bound");
    expect(restored.existingWorktreePath).toBe("/repos/checkout");
    expect(
      changeDraftProject({ ...moved, threadMode: "new_thread" }, task.projectId, task),
    ).toMatchObject({ threadId: "", existingWorktreePath: "/repos/checkout" });
  });

  it("pads a stored single-digit hour so the time input shows it", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "9:05" },
    });
    expect(draft.timeOfDay).toBe("09:05");
  });

  it("keeps a fixed run time and rejects a cleared one", () => {
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay: "14:30" },
    });
    expect(scheduleFromDraft(draft)).toEqual({ type: "fixed_time", timeOfDay: "14:30" });
    // A native time input reports "" when it is cleared or only partly filled.
    expect(scheduleFromDraft({ ...draft, timeOfDay: "" })).toBeNull();
  });

  it("saves the time changed elsewhere while the user was looking at another schedule type", () => {
    const daily = (timeOfDay: string): ScheduledTask => ({
      ...legacyTask,
      schedule: { type: "fixed_time", timeOfDay },
    });
    const base = taskToDraft(daily("09:00"));
    const updated = daily("14:00");
    const { draft } = rebaseTaskDraft(
      { base, draft: { ...base, scheduleMode: "interval" } },
      updated,
    );
    expect(draft.scheduleMode).toBe("interval");
    expect(scheduleFromDraft({ ...draft, scheduleMode: "fixed", title: "Renamed" })).toEqual(
      updated.schedule,
    );
  });
});

describe("scheduled task destination", () => {
  it("unbinding leaves the shared checkout for a new worktree from the remote", () => {
    const rootBound = taskToDraft({
      ...legacyTask,
      threadId: ThreadId.make("thread:bound"),
      workspaceStrategy: { type: "root" },
    });
    expect(unbindDraftFromThread(rootBound)).toMatchObject({
      threadId: "",
      workspaceMode: "worktree",
      startFromOrigin: true,
    });
  });
});

it("merges days changed elsewhere into an open form unless its days were edited", () => {
  const at = (weekdays: number[]): ScheduledTask => ({
    ...legacyTask,
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays },
  });
  const opened = taskToDraft(at([1, 2]));
  const days = (draft: typeof opened) =>
    rebaseTaskDraft({ base: opened, draft }, at([5])).draft.weekdays;
  expect(days({ ...opened, title: "Renamed" })).toEqual(new Set([5]));
  expect(days({ ...opened, weekdays: new Set([1, 3]) })).toEqual(new Set([1, 3]));
});

it("keeps a value put back to what the form opened with once it was changed elsewhere", () => {
  const opened = taskToDraft(legacyTask);
  const elsewhere: ScheduledTask = {
    ...legacyTask,
    title: "Morning report",
    threadMode: "fresh_session",
    workspaceStrategy: { type: "worktree", baseRef: "main" },
  };
  const edited = rebaseTaskDraft(
    {
      base: opened,
      draft: { ...opened, title: "Team summary", threadMode: "continue", baseRef: "develop" },
    },
    elsewhere,
  );
  const restored = {
    ...edited,
    draft: {
      ...edited.draft,
      title: opened.title,
      threadMode: opened.threadMode,
      baseRef: opened.baseRef,
    },
  };
  // Any task's run sends the list again.
  expect(rebaseTaskDraft(restored, { ...elsewhere }).draft).toMatchObject({
    title: opened.title,
    threadMode: opened.threadMode,
    baseRef: "release",
  });
  // A field put back before anyone else changed it is untouched and still follows.
  const untouched = rebaseTaskDraft(
    { base: opened, draft: { ...opened, title: "Team summary" } },
    { ...legacyTask },
  );
  expect(rebaseTaskDraft({ ...untouched, draft: opened }, elsewhere).draft.title).toBe(
    "Morning report",
  );
});

it("follows a field changed elsewhere when only its neighbour was edited here", () => {
  const opened = taskToDraft(legacyTask);
  const branch = (baseRef: string, projectId = legacyTask.projectId): ScheduledTask => ({
    ...legacyTask,
    projectId,
    workspaceStrategy: { type: "worktree", baseRef },
  });
  // Same group: the toggle was edited here and put back, the branch changed elsewhere.
  const toggled = rebaseTaskDraft(
    { base: opened, draft: { ...opened, startFromOrigin: !opened.startFromOrigin } },
    branch("dev"),
  );
  expect(toggled.draft.baseRef).toBe("release");
  const restored = {
    ...toggled,
    draft: { ...toggled.draft, startFromOrigin: opened.startFromOrigin },
  };
  expect(rebaseTaskDraft(restored, branch("dev")).draft.baseRef).toBe("dev");
  // The checkout joins the destination only while the projects differ.
  const moved = rebaseTaskDraft(
    { base: opened, draft: { ...opened, threadMode: "continue" } },
    branch("release", ProjectId.make("other")),
  );
  expect(rebaseTaskDraft(moved, branch("dev")).draft).toMatchObject({
    threadMode: "continue",
    baseRef: "dev",
  });
  // Picking another project clears the branch: that is no edit of the opening project's branch.
  const away = rebaseTaskDraft(
    { base: opened, draft: changeDraftProject(opened, "project:other", legacyTask) },
    branch("dev"),
  );
  const back = rebaseTaskDraft(away, branch("release"));
  const returned = {
    ...back,
    draft: changeDraftProject(back.draft, legacyTask.projectId, branch("release")),
  };
  expect(rebaseTaskDraft(returned, branch("hotfix")).draft.baseRef).toBe("hotfix");
});

it("keeps an edited schedule put back after its type was changed elsewhere", () => {
  const opened = taskToDraft(legacyTask);
  const elsewhere: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "fixed_time", timeOfDay: "09:00" },
  };
  const edited = rebaseTaskDraft(
    { base: opened, draft: { ...opened, intervalMinutes: "30" } },
    elsewhere,
  );
  const restored = {
    ...edited,
    draft: { ...edited.draft, intervalMinutes: opened.intervalMinutes },
  };
  expect(scheduleFromDraft(rebaseTaskDraft(restored, { ...elsewhere }).draft)).toEqual(
    legacyTask.schedule,
  );
});

describe("one-time scheduled tasks", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the offset of an edited run time when the time was also changed elsewhere", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const once = (runAt: string): ScheduledTask => ({
      ...legacyTask,
      schedule: { type: "once", runAt },
    });
    // The second 01:30 of the night the clocks go back.
    const base = taskToDraft(once("2027-11-07T09:30:00.000Z"));
    const { draft } = rebaseTaskDraft(
      { base, draft: { ...base, runAt: "2027-11-07T01:35" } },
      once("2027-11-06T19:00:00.000Z"),
    );
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt: "2027-11-07T09:35:00.000Z" });
  });

  it("round-trips the run time through the local date-time input", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const runAt = "2026-11-03T17:00:42.000Z";
    const draft = taskToDraft({ ...legacyTask, schedule: { type: "once", runAt } });
    expect(draft.scheduleMode).toBe("once");
    expect(scheduleFromDraft(draft)).toEqual({ type: "once", runAt });
    vi.stubEnv("TZ", "America/New_York");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toEqual({ type: "once", runAt });
    const moved = scheduleFromDraft({ ...draft, runAt: "2026-11-04T09:30" });
    expect(moved).toEqual({ type: "once", runAt: new Date("2026-11-04T09:30").toISOString() });
    expect(scheduleFromDraft({ ...draft, runAt: "" })).toBeNull();
  });

  it("rejects a time skipped by daylight saving", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2027-03-14T18:00:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2027-03-14T02:30" })).toBeNull();
  });

  it("keeps the saved offset when an edit stays in an hour that repeats", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    // 01:30 PST, the second 01:30 on 2026-11-01.
    const draft = taskToDraft({
      ...legacyTask,
      schedule: { type: "once", runAt: "2026-11-01T09:30:00.000Z" },
    });
    expect(scheduleFromDraft({ ...draft, runAt: "2026-11-01T01:35" })).toEqual({
      type: "once",
      runAt: "2026-11-01T09:35:00.000Z",
    });
  });
});

describe("webhook scheduled tasks", () => {
  const signature = { header: "x-signature", encoding: "base64", prefix: "" } as const;
  const webhookTask: ScheduledTask = {
    ...legacyTask,
    schedule: { type: "webhook", signature },
    webhook: { path: "/api/hooks/legacy-task/token", url: null, hasSecret: true },
  };

  it("round-trips dedupe settings, clears them, and rejects invalid windows", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 10,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, dedupe },
    });
    expect(scheduleFromDraft(draft)).not.toHaveProperty("dedupe");
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: " \n ",
        coalesceKey: " \t ",
        coalesceWindowSeconds: "",
      }),
    ).toMatchObject({ dedupe: {} });
    expect(
      scheduleFromDraft({
        ...draft,
        replayKey: `  ${dedupe.replayKey}  `,
        coalesceKey: `\t${dedupe.coalesceKey}\n`,
      }),
    ).toMatchObject({ dedupe });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toMatchObject({ dedupe: {} });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "" })).toMatchObject({
      dedupe: { replayKey: dedupe.replayKey, coalesceKey: dedupe.coalesceKey },
    });
    for (const coalesceWindowSeconds of ["9", "3601", "1.5", "abc"]) {
      expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds })).toBeNull();
    }
  });

  it("keeps a stored secret when the secret field is left blank", () => {
    const draft = taskToDraft(webhookTask);
    expect(draft.scheduleMode).toBe("webhook");
    expect(draft.signatureSecret).toBe("");
    expect(scheduleFromDraft(draft)).toEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, signatureSecret: " new " })).toEqual({
      type: "webhook",
      signature: { ...signature, secret: "new" },
      maxDeliveryAgeMinutes: null,
    });
  });

  it("round-trips the max age, treats blank as no limit, and rejects an invalid limit", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: 90 },
    });
    expect(draft.maxDeliveryAgeMinutes).toBe("90");
    expect(scheduleFromDraft(draft)).toMatchObject({ maxDeliveryAgeMinutes: 90 });
    for (const blank of ["", "  "]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: blank })).toMatchObject({
        maxDeliveryAgeMinutes: null,
      });
    }
    for (const invalid of ["0", "-5", "1.5", "abc", "1441"]) {
      expect(scheduleFromDraft({ ...draft, maxDeliveryAgeMinutes: invalid })).toBeNull();
    }
  });

  it("omits untouched dedupe settings when renaming a webhook", () => {
    const dedupe = {
      replayKey: "{{headers.delivery-id}}",
      coalesceKey: "{{body.id}}",
      coalesceWindowSeconds: 120,
    };
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, dedupe },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).toStrictEqual({
      type: "webhook",
      signature,
      maxDeliveryAgeMinutes: null,
    });
    expect(scheduleFromDraft({ ...draft, coalesceWindowSeconds: "240" })).toMatchObject({
      dedupe: { ...dedupe, coalesceWindowSeconds: 240 },
    });
    expect(
      scheduleFromDraft({ ...draft, replayKey: "", coalesceKey: "", coalesceWindowSeconds: "" }),
    ).toStrictEqual({ type: "webhook", signature, maxDeliveryAgeMinutes: null, dedupe: {} });
  });

  it("sends untouched filters and dedupe whole when the server has none to keep", () => {
    const dedupe = { replayKey: "{{body.id}}" };
    const filters = [{ path: "body.action", op: "exists" }] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, dedupe, filters },
    });
    const inherited = scheduleFromDraft(draft, cannotInheritWebhookSettings("webhook", "webhook"));
    expect(inherited).not.toHaveProperty("filters");
    expect(inherited).not.toHaveProperty("dedupe");
    // Another client switched the task to an interval while the form was open.
    expect(
      scheduleFromDraft(draft, cannotInheritWebhookSettings("webhook", "interval")),
    ).toMatchObject({ dedupe, filters });
  });

  it("sends filters only when the form changed them", () => {
    const filters = [
      { path: "headers.x-github-event", op: "equals", value: "pull_request" },
      { path: "body.action", op: "in", value: ["opened", "reopened"] },
    ] as const;
    const draft = taskToDraft({
      ...webhookTask,
      schedule: { type: "webhook", signature, filters },
    });
    expect(draft.filters.map((filter) => filter.op)).toEqual(["equals", "in"]);
    // A title-only save leaves the key out, so the server keeps whatever is stored now.
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, filters: draft.filters.slice(0, 1) })).toMatchObject({
      filters: filters.slice(0, 1),
    });
    // Removing every row is a change, so it clears the stored filters.
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [{ id: "f1", path: "body.action", op: "in", value: " , " }],
      }),
    ).toBeNull();
  });

  it.each(["body.action.", "body..action", "query."])(
    "says the filter path %s has an empty part",
    (path) => {
      const parsed = parseWebhookFilterDrafts([{ id: "f1", path, op: "exists", value: "" }]);
      expect(parsed).toEqual({ error: expect.stringContaining("empty part in its path") });
    },
  );

  it("keeps untouched legacy filter paths when editing other fields, but rejects submitting them", () => {
    const draft = taskToDraft({
      ...webhookTask,
      schedule: {
        type: "webhook",
        signature,
        filters: [{ path: "body.action.", op: "exists" }],
      },
    });
    expect(scheduleFromDraft({ ...draft, title: "Renamed" })).not.toHaveProperty("filters");
    expect(scheduleFromDraft({ ...draft, title: "Renamed" }, true)).toBeNull();
    expect(
      scheduleFromDraft({
        ...draft,
        filters: [...draft.filters, { id: "f2", path: "body.repo", op: "exists", value: "" }],
      }),
    ).toBeNull();
    expect(scheduleFromDraft({ ...draft, filters: [] })).toMatchObject({ filters: [] });
  });
});

describe("scheduled task model defaults", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const projectId = ProjectId.make("project");
  const environmentSelection = {
    instanceId,
    model: "environment-model",
    options: [{ id: "reasoning", value: "high" }],
  };
  const projectSelection = { instanceId, model: "project-model" };
  const config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultModelSelection: environmentSelection },
    providers: [
      {
        instanceId,
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [
          { slug: "first-model", name: "First", isCustom: false, capabilities: null },
          {
            slug: "catalog-default",
            name: "Default",
            isDefault: true,
            isCustom: false,
            capabilities: null,
          },
          { slug: "environment-model", name: "Environment", isCustom: false, capabilities: null },
          { slug: "project-model", name: "Project", isCustom: false, capabilities: null },
        ],
      },
    ],
  } as unknown as ServerConfig;
  const resolve = (
    value: ServerConfig,
    project: { id: typeof projectId; defaultModelSelection?: typeof projectSelection } | null,
  ) =>
    scheduledTaskDefaultModel(
      value.settings,
      project,
      deriveProviderInstanceEntries(value.providers),
    );
  it("uses the advertised default instead of catalog order when no default is configured", () => {
    expect(
      resolve({ ...config, settings: { ...config.settings, defaultModelSelection: null } }, null),
    ).toEqual({ instanceId, model: "catalog-default" });
  });
  it("skips models the user hid, unless the saved default is a custom model", () => {
    const hiding = (hiddenModels: ReadonlyArray<string>, isCustom = false) => {
      const [provider] = config.providers;
      const other = {
        ...provider,
        instanceId: ProviderInstanceId.make("other"),
        models: [{ slug: "other-default", name: "Other", isDefault: true, isCustom: false }],
      };
      return {
        settings: {
          ...config.settings,
          providerModelPreferences: { [instanceId]: { hiddenModels, modelOrder: [] } },
        },
        providers: [
          other,
          {
            ...provider,
            models: provider!.models.map((model) =>
              model.slug === "environment-model" ? { ...model, isCustom } : model,
            ),
          },
        ],
      } as unknown as ServerConfig;
    };
    expect(resolve(hiding(["environment-model"]), null)).toEqual({
      instanceId,
      model: "catalog-default",
    });
    expect(resolve(hiding(["environment-model", "catalog-default"]), null)).toEqual({
      instanceId,
      model: "first-model",
    });
    expect(resolve(hiding(["environment-model"], true), null)).toEqual(environmentSelection);
  });
  it("falls back to the environment default when the project provider is unavailable", () => {
    expect(
      resolve(config, {
        id: projectId,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("unavailable"),
          model: "missing",
        },
      }),
    ).toEqual(environmentSelection);
  });
});

it("rejects dedupe templates without a request placeholder", () => {
  const draft = taskToDraft({ ...legacyTask, schedule: { type: "webhook", signature: null } });
  expect(scheduleFromDraft({ ...draft, replayKey: "literal" })).toBeNull();
  expect(scheduleFromDraft({ ...draft, coalesceKey: "{{body.bad" })).toBeNull();
});

// The host locale's clock for a wall time, so these pass in any locale (digits, day period, zero padding).
function clock(hour12: boolean, hour: number, minute: number) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
    hour12,
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, hour, minute));
}

it("appends the server zone only to fixed-time schedule labels", () => {
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "16:31" }, "24-hour", "Etc/UTC")).toBe(
    `Daily at ${clock(false, 16, 31)} UTC`,
  );
  expect(scheduleLabel({ type: "fixed_time", timeOfDay: "09:00" }, "24-hour")).toBe(
    `Daily at ${clock(false, 9, 0)}`,
  );
  expect(scheduleLabel({ type: "interval", everyMs: 60_000 }, "24-hour", "Etc/UTC")).toBe(
    "Every 1 min",
  );
  const legacyInterval = { type: "interval", everyMs: 30_000 } as const;
  expect(scheduleLabel(legacyInterval, "24-hour", "Etc/UTC")).toBe("Every 1 min");
  expect(taskToDraft({ ...legacyTask, schedule: legacyInterval }).intervalMinutes).toBe("1");
  expect(scheduleLabel({ type: "webhook", signature: null }, "24-hour", "Etc/UTC")).toBe(
    "On webhook",
  );
});

it("labels a run postponed by a usage limit with the day-aware retry time", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-01T07:00:00.000Z"));
  const deferral = (retryAt: string) => ({ retryAt, attempt: 0, message: "Rate limit reached." });
  expect(usageLimitRetryLabel(deferral("2026-11-01T12:00:30.000Z"), "24-hour", "Etc/UTC")).toBe(
    `Postponed by a usage limit: runs again ${clock(false, 12, 0)}`,
  );
  expect(usageLimitRetryLabel(deferral("2026-11-02T09:00:30.000Z"), "24-hour", "Etc/UTC")).toBe(
    `Postponed by a usage limit: runs again tomorrow at ${clock(false, 9, 0)}`,
  );
});

it("labels the weekdays a schedule runs on, whatever order or repeats it stores", () => {
  const label = (weekdays: Array<number>) =>
    scheduleLabel(
      { type: "fixed_time", timeOfDay: "09:00", weekdays },
      "24-hour",
      undefined,
      null,
      undefined,
      "en-US",
    );
  const at = clock(false, 9, 0);
  expect(label([1, 1, 2, 3, 4])).toBe(`Mon, Tue, Wed, Thu at ${at}`);
  expect(label([0, 1, 2, 3, 4, 5, 6])).toBe(`Daily at ${at}`);
  expect(label([5, 1, 3])).toBe(`Mon, Wed, Fri at ${at}`);
});

it("shows schedule times in the Time format setting", () => {
  const daily = { type: "fixed_time", timeOfDay: "17:30" } as const;
  expect(scheduleLabel(daily, "24-hour")).toBe(`Daily at ${clock(false, 17, 30)}`);
  expect(scheduleLabel(daily, "12-hour")).toBe(`Daily at ${clock(true, 17, 30)}`);
  const midnight = scheduleLabel({ type: "fixed_time", timeOfDay: "0:05" }, "24-hour");
  expect(midnight).toBe(`Daily at ${clock(false, 0, 5)}`);
  // An h24 clock would print midnight as 24:05 in both the label and the helper.
  expect(midnight).not.toContain("24");

  // A local wall time, so the label reads 17:30 in any host zone.
  const runAt = new Date(2026, 10, 20, 17, 30);
  const once = { type: "once", runAt: runAt.toISOString() } as const;
  for (const hour12 of [false, true]) {
    const dateTime = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
      hour12,
    }).format(runAt);
    expect(scheduleLabel(once, hour12 ? "12-hour" : "24-hour")).toBe(`Once, ${dateTime}`);
  }
});
