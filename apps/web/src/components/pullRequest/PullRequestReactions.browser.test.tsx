import { EnvironmentId, ProjectId, type PullRequestReaction } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.send }));
const activity = Atom.make<AsyncResult.AsyncResult<unknown>>(AsyncResult.initial());
// What `activity` shows while disconnected: a cached value dated as new.
const cached = Atom.make(AsyncResult.success(null, { timestamp: Number.MAX_SAFE_INTEGER }));
vi.mock("~/state/pullRequests", () => ({
  pullRequestEnvironment: {
    setReaction: {},
    activity: () => cached,
    activityHostRead: () => activity,
  },
}));

import { PullRequestReactionBar } from "./PullRequestReactions";

it("keeps the latest reaction choice when an older toggle fails", async () => {
  state.send.mockReset();
  let failFirst = () => {};
  let finishLater = () => {};
  state.send
    .mockReturnValueOnce(new Promise((resolve) => (failFirst = () => resolve({ _tag: "Failure" }))))
    .mockReturnValue(
      new Promise(
        (resolve) => (finishLater = () => resolve({ _tag: "Success", value: undefined })),
      ),
    );
  await using screen = await render(
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={[{ content: "thumbs-up", count: 1, viewerHasReacted: false, actors: ["other"] }]}
      canReact={true}
      onRefresh={() => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 2", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  const latest = screen.getByRole("button", { name: "thumbs up, 2", exact: true });
  await expect.element(latest).toHaveAttribute("aria-pressed", "true");

  await act(() => failFirst());
  await expect.element(latest).toHaveAttribute("aria-pressed", "true");
  await act(() => finishLater());
});

it("shows a reaction removed on the host after its toggle synced", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const others: PullRequestReaction = {
    content: "thumbs-up",
    count: 1,
    viewerHasReacted: false,
    actors: ["other"],
  };
  const ui = (reactions: ReadonlyArray<PullRequestReaction>) => (
    <PullRequestReactionBar
      environmentId={EnvironmentId.make("test")}
      reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
      reactions={reactions}
      canReact={true}
      onRefresh={() => {}}
    />
  );
  await using screen = await render(ui([others]));
  await userEvent.click(screen.getByRole("button", { name: "thumbs up, 1", exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 2", exact: true }))
    .toHaveAttribute("aria-pressed", "true");

  await screen.rerender(ui([{ ...others, count: 2, viewerHasReacted: true }]));
  await screen.rerender(ui([others]));
  expect(screen.getByRole("button", { name: "thumbs up, 2", exact: true }).elements().length).toBe(
    0,
  );
  await expect
    .element(screen.getByRole("button", { name: "thumbs up, 1", exact: true }))
    .toHaveAttribute("aria-pressed", "false");
});

it("drops a saved reaction that was removed elsewhere before the next read", async () => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const beforeSave = AsyncResult.success(null, { timestamp: 1 });
  registry.mount(activity);
  registry.set(activity, beforeSave);
  const ui = (inActivity: boolean) => (
    <RegistryContext.Provider value={registry}>
      <PullRequestReactionBar
        environmentId={EnvironmentId.make("test")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        reactions={[]}
        canReact={true}
        inActivity={inActivity}
        onRefresh={() => registry.set(activity, AsyncResult.waiting(beforeSave))}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(ui(false));
  await userEvent.click(screen.getByRole("button", { name: "Add a reaction" }));
  await userEvent.click(screen.getByRole("button", { name: "heart", exact: true }));
  const mine = screen.getByRole("button", { name: "heart, 1", exact: true });
  await expect.element(mine).toHaveAttribute("aria-pressed", "true");

  // The read answers what it did before the click, so the list itself does not change.
  const read = AsyncResult.success(null, { timestamp: Number.MAX_SAFE_INTEGER });
  await act(() => registry.set(activity, read));
  await expect.element(mine).toBeVisible();

  await act(() => registry.set(activity, AsyncResult.waiting(read)));
  await screen.rerender(ui(true));
  await expect.element(mine).toBeVisible();
  await act(() => registry.set(activity, read));
  await expect.element(mine).not.toBeInTheDocument();
});

it.each([
  ["added", false, "thumbs up, 2"],
  ["removed", true, "thumbs up, 1"],
] as const)("keeps a saved reaction %s before a disconnect", async (_name, before, after) => {
  state.send.mockReset();
  state.send.mockResolvedValue({ _tag: "Success", value: undefined });
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const answered = AsyncResult.success(null, { timestamp: 1 });
  registry.mount(activity);
  registry.set(activity, answered);
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <PullRequestReactionBar
        environmentId={EnvironmentId.make("test")}
        reference={{ projectId: ProjectId.make("project"), repository: "owner/repo", number: 1 }}
        reactions={[
          { content: "thumbs-up", count: before ? 2 : 1, viewerHasReacted: before, actors: ["o"] },
        ]}
        canReact={true}
        onRefresh={() => registry.set(activity, AsyncResult.waiting(answered))}
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: /^thumbs up,/ }));
  const saved = screen.getByRole("button", { name: after, exact: true });
  await expect.element(saved).toHaveAttribute("aria-pressed", String(!before));
  // The connection drops during the read, and the query settles on its cached value.
  await act(() => registry.set(activity, answered));
  await expect.element(saved).toHaveAttribute("aria-pressed", String(!before));
});
