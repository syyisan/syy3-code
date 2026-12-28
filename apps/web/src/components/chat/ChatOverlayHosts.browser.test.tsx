import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { act, render } from "../../../test/render";
import type { PullRequestThreadDialog } from "../PullRequestThreadDialog";

type DialogProps = Parameters<typeof PullRequestThreadDialog>[0];
const dialogs = vi.hoisted(() => ({ shown: new Map<string, unknown>() }));
vi.mock(import("../PullRequestThreadDialog"), () => ({
  PullRequestThreadDialog: ((props: DialogProps) => {
    dialogs.shown.set(props.initialReference ?? "", props);
    return <div role="dialog">{props.initialReference}</div>;
  }) as never,
}));

import { openPullRequestThreadDialog, PullRequestThreadDialogHost } from "./ChatOverlayHosts";

it("leaves a newer checkout dialog alone when an earlier checkout finishes", async () => {
  dialogs.shown.clear();
  const onPrepared = vi.fn();
  const host = (threadKey: string) => (
    <AppAtomRegistryProvider>
      <PullRequestThreadDialogHost
        threadKey={threadKey}
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make(threadKey)}
        cwd="/repo"
        onPrepared={onPrepared}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(host("first"));
  await act(() => openPullRequestThreadDialog("first", "#42"));
  const first = dialogs.shown.get("#42") as DialogProps;
  await act(() => openPullRequestThreadDialog("second", "#43"));
  await screen.rerender(host("second"));
  const second = screen.getByRole("dialog");
  await expect.element(second).toHaveTextContent("#43");

  const checkout = { branch: "pr-42", worktreePath: null, pullRequestUrl: "https://example.com" };
  await act(() => {
    void first.onPrepared(checkout);
    first.onOpenChange(false);
  });
  expect(onPrepared).not.toHaveBeenCalled();
  await expect.element(second).toHaveTextContent("#43");

  const current = dialogs.shown.get("#43") as DialogProps;
  await act(() => {
    void current.onPrepared(checkout);
    current.onOpenChange(false);
  });
  expect(onPrepared).toHaveBeenCalledOnce();
  await expect.element(second).not.toBeInTheDocument();
});
