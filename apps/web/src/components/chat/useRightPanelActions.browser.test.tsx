import { EnvironmentId, ThreadId, TurnItemId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { useDiffPanelStore } from "../../diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { useRightPanelActions } from "./useRightPanelActions";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
type Actions = ReturnType<typeof useRightPanelActions>;

it("opens Diff from the shortcut only when there is a diff to show", async () => {
  useDiffPanelStore.setState(useDiffPanelStore.getInitialState(), true);
  useRightPanelStore.setState({ byThreadKey: {} });
  const current: { actions: Actions | null } = { actions: null };

  function Probe({ diffAvailable }: { diffAvailable: boolean }) {
    const panel = useRightPanelStore((state) =>
      selectThreadRightPanelState(state.byThreadKey, threadRef),
    );
    const actions = useRightPanelActions({
      activeThreadRef: threadRef,
      diffAvailable,
      diffOpen: panel.isOpen && panel.activeSurfaceId === "diff",
      activePreviewState: { sessions: {} },
      deviceState: {},
      embedded: true,
    } as unknown as Parameters<typeof useRightPanelActions>[0]);
    return (
      <div
        ref={() => {
          current.actions = actions;
        }}
      />
    );
  }
  const press = async () => {
    let handled: boolean | void = undefined;
    await act(async () => {
      handled = current.actions!.shortcuts["diff.toggle"]();
    });
    return handled;
  };
  const isOpen = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).isOpen;

  // The hook probe does not navigate.
  await using screen = await render(<Probe diffAvailable={false} />, { router: false });
  expect(await press()).toBe(false);
  expect(isOpen()).toBe(false);

  await screen.rerender(<Probe diffAvailable />);
  await press();
  expect(isOpen()).toBe(true);

  // The last tracked repository is gone: Diff can still close, but does not open again.
  await screen.rerender(<Probe diffAvailable={false} />);
  await press();
  expect(isOpen()).toBe(false);
  expect(await press()).toBe(false);
  expect(isOpen()).toBe(false);

  // A tool call's diff does not come from Git.
  await act(async () =>
    useDiffPanelStore.getState().selectToolCall(threadRef, {
      threadId: threadRef.threadId,
      itemId: TurnItemId.make("edit"),
      revision: "1",
    }),
  );
  await press();
  expect(isOpen()).toBe(true);
});

it.each([
  ["/work/project", "src/main.ts", "/work/project/src/main.ts"],
  ["C:\\work\\project", "src/main.ts", "C:\\work\\project\\src\\main.ts"],
])("copies a file tab's full path under %s without the Clipboard API", async (cwd, path, full) => {
  const copied: string[] = [];
  using _clipboard = vi.spyOn(navigator, "clipboard", "get").mockReturnValue(undefined as never);
  using _execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
    copied.push((document.activeElement as HTMLTextAreaElement).value);
    return true;
  });
  const current: { actions: Actions | null } = { actions: null };

  function Probe() {
    const actions = useRightPanelActions({
      activeThreadRef: threadRef,
      activePreviewState: { sessions: {} },
      deviceState: {},
      embedded: true,
      gitCwd: null,
      activeProjectCwd: cwd,
    } as unknown as Parameters<typeof useRightPanelActions>[0]);
    return (
      <div
        ref={() => {
          current.actions = actions;
        }}
      />
    );
  }

  await using _screen = await render(<Probe />, { router: false });
  await act(async () => current.actions!.copyRightPanelFilePathStable(path));
  expect(copied).toEqual([full]);
});
