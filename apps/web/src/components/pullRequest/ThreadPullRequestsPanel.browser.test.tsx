import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadPullRequestsPanel } from "./ThreadPullRequestsPanel";

const environmentId = EnvironmentId.make("environment");
const link = (
  number: number,
  title: string,
  input: Partial<ThreadPullRequestLink>,
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "owner/repo",
  number,
  url: `https://github.com/owner/repo/pull/${number}`,
  source: "agent",
  linkedAt: `2026-10-30T00:00:0${number}.000Z`,
  snapshot: {
    state: "open",
    title,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-10-30T00:00:00.000Z",
  },
  stack: null,
  ...input,
});
const thread = {
  projectId: ProjectId.make("project"),
  issues: [],
  pullRequests: [
    link(1, "Add the export button", { source: "created" }),
    link(2, "Rework the importer", { reviewTarget: true }),
    link(3, "Earlier attempt at the same fix", {}),
  ],
};

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() =>
    new Map([
      [environmentId, { environment: { capabilities: {} }, settings: DEFAULT_SERVER_SETTINGS }],
    ])) as never,
  useProjects: () => [],
  useQuietThreadShell: (() => thread) as never,
}));
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  useSharedPullRequestSummary: () => null,
  sharedPullRequestSummaryAtom: (() => Atom.make(null)) as never,
}));

const panel = () => (
  <div style={{ width: 360, height: 300 }}>
    <ThreadPullRequestsPanel threadRef={{ environmentId, threadId: ThreadId.make("thread") }} />
  </div>
);

it("marks only the pull requests whose merge leaves the thread open, and explains every one", async () => {
  await using _screen = await render(panel());
  const mark = page.getByRole("img", {
    name: "Linked for reference. Merging this does not settle the thread",
  });
  await expect.element(mark).toBeVisible();
  expect(mark.elements()).toHaveLength(1);
  expect(mark.element().closest("a")).toHaveAttribute("href", thread.pullRequests[2]!.url);

  await userEvent.hover(page.getByText(/#1$/));
  await expect
    .element(page.getByText("Merging this can settle the thread", { exact: true }))
    .toBeVisible();
  await userEvent.hover(page.getByText(/#2$/));
  await expect
    .element(page.getByText("Linked for review. Merging this can settle the thread"))
    .toBeVisible();
});
