import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  threads: [] as unknown[],
  unarchive: vi.fn(),
  confirmAndDelete: vi.fn(),
}));

vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => ({
    scope: { kind: "all", environmentIds: ["environment"] },
    groups: [],
    environments: [],
  })) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [
      {
        environmentId: "environment",
        snapshot: {
          projects: [{ id: "project", title: "Project", workspaceRoot: "/project" }],
          threads: state.threads,
        },
      },
    ],
    error: null,
    isLoading: false,
    refresh: () => {},
  })) as never,
}));
vi.mock(import("../../hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => ({
    unarchiveThread: state.unarchive,
    confirmAndDeleteThread: state.confirmAndDelete,
  })) as never,
}));
vi.mock(import("../ProjectFavicon"), () => ({ ProjectFavicon: (() => null) as never }));

import { render } from "../../../test/render";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ArchivedThreadsPanel } from "./ArchivedThreadsPanel";

const environmentId = EnvironmentId.make("environment");

function archivedThread(id: string, title: string, sideChat: boolean) {
  const base = makeThreadProjectionFixture().thread;
  return {
    ...base,
    id: ThreadId.make(id),
    title,
    projectId: "project",
    createdAt: DateTime.makeUnsafe("2026-12-18T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-12-19T00:00:00.000Z"),
    latestUserMessageAt: null,
    latestRunId: null,
    activeRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    pendingBackgroundTasks: [],
    archivedAt: DateTime.makeUnsafe("2026-12-19T00:00:00.000Z"),
    lineage: {
      parentThreadId: ThreadId.make("parent"),
      relationshipToParent: "fork",
      ...(sideChat ? { sideChat: true } : {}),
    },
  };
}

it("marks archived side chats and restores or deletes them from here", async () => {
  state.unarchive.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.confirmAndDelete.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.threads = [archivedThread("side", "Asked about caching", true)];
  await using screen = await render(<ArchivedThreadsPanel />);
  await expect.element(screen.getByText("Asked about caching", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/Side chat · Archived/)).toBeVisible();

  await screen.getByRole("button", { name: "Unarchive Asked about caching" }).click();
  expect(state.unarchive).toHaveBeenCalledWith({ environmentId, threadId: "side" });

  await screen.getByRole("button", { name: "Delete Asked about caching" }).click();
  expect(state.confirmAndDelete).toHaveBeenCalledWith(
    { environmentId, threadId: "side" },
    "Asked about caching",
  );
});

it("does not mark an archived thread that is not a side chat", async () => {
  state.threads = [archivedThread("plain", "Plain thread", false)];
  await using screen = await render(<ArchivedThreadsPanel />);
  await expect.element(screen.getByText("Plain thread", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/Side chat/)).not.toBeInTheDocument();
});
