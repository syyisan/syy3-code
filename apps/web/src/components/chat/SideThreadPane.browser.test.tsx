import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  archive: vi.fn(),
  confirm: vi.fn(),
  confirmThreadArchive: false,
  canOperate: true,
  latestUserMessageAt: "2026-12-19T00:00:00.000Z" as string | null,
}));

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => undefined) as never,
}));
vi.mock(import("../../hooks/useThreadActions"), async (original) => ({
  ...(await original()),
  useThreadActions: (() => ({ archiveThread: state.archive })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((select: (settings: unknown) => unknown) =>
    select({ confirmThreadArchive: state.confirmThreadArchive })) as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: (() => ({ dialogs: { confirm: state.confirm } })) as never,
}));
vi.mock(import("../../hooks/useOpenSurfaceInMainView"), () => ({
  useOpenSurfaceInMainView: (() => () => {}) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({
    id: "side",
    title: "Side chat title",
    lineage: { sideChat: true, parentThreadId: "parent", relationshipToParent: "fork" },
    latestUserMessageAt: state.latestUserMessageAt,
    runtime: null,
    deletedAt: null,
  })) as never,
  useQuietThreadProjection: (() => null) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (() => state.canOperate) as never,
}));
vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: (() => "ready") as never,
}));
vi.mock(import("../../state/threads"), async (original) => ({
  ...(await original()),
  useEnvironmentThread: (() => null) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async () => AsyncResult.success(undefined)) as never,
}));
vi.mock(import("../../threadRoutes"), async (original) => ({
  ...(await original()),
  isThreadRouteSnapshotAuthoritative: (() => true) as never,
}));
vi.mock(import("../ThreadRouteView"), () => ({
  useOpenThreadFamily: (() => {}) as never,
}));
vi.mock(import("../ChatView"), () => ({ default: (() => null) as never }));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { render } from "../../../test/render";
import {
  selectThreadRightPanelState,
  type ThreadSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { ToastProvider } from "../ui/toast";
import SideThreadPane from "./SideThreadPane";

const environmentId = EnvironmentId.make("environment");
const parentRef = scopeThreadRef(environmentId, ThreadId.make("parent"));
const sideId = ThreadId.make("side");

function openSurface() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useRightPanelStore.getState().openThread(parentRef, sideId);
  const surface = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    parentRef,
  ).surfaces.find((entry) => entry.kind === "thread")!;
  return surface as ThreadSurface;
}

function pane(options: { confirmArchive?: boolean; canOperate?: boolean } = {}) {
  state.archive.mockReset();
  state.confirm.mockReset();
  state.confirmThreadArchive = options.confirmArchive ?? false;
  state.canOperate = options.canOperate ?? true;
  return (
    <ToastProvider timeout={0}>
      <SideThreadPane
        parentRef={parentRef}
        surface={openSurface()}
        parentPanel={{ hostRef: parentRef, openToolDiff: () => {}, runShellCommand: () => {} }}
        onClose={() => {}}
      />
    </ToastProvider>
  );
}

const surfaceCount = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, parentRef).surfaces.length;

it("archives the side chat from its header and closes the tab", async () => {
  const element = pane();
  state.archive.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(element);
  expect(surfaceCount()).toBe(1);
  await screen.getByRole("button", { name: "Archive side chat" }).click();
  expect(state.archive).toHaveBeenCalledWith(scopeThreadRef(environmentId, sideId));
  await vi.waitFor(() => expect(surfaceCount()).toBe(0));
});

it("offers archive instead of delete in the header", async () => {
  await using screen = await render(pane());
  await expect
    .element(screen.getByRole("button", { name: "Delete side chat" }))
    .not.toBeInTheDocument();
});

it("asks first when the archive confirmation is on, and stops when declined", async () => {
  const element = pane({ confirmArchive: true });
  state.confirm.mockResolvedValue(false);
  await using screen = await render(element);
  await screen.getByRole("button", { name: "Archive side chat" }).click();
  expect(state.confirm).toHaveBeenCalledWith('Archive thread "Side chat title"?');
  expect(state.archive).not.toHaveBeenCalled();
  expect(surfaceCount()).toBe(1);
});

it("keeps the tab and shows the refusal when archiving fails", async () => {
  const element = pane();
  state.archive.mockResolvedValue(
    AsyncResult.failure(Cause.fail(new Error("Cannot archive while delegated tasks run"))),
  );
  await using screen = await render(element);
  await screen.getByRole("button", { name: "Archive side chat" }).click();
  await expect.element(screen.getByText("Failed to archive thread")).toBeVisible();
  await expect.element(screen.getByText("Cannot archive while delegated tasks run")).toBeVisible();
  expect(surfaceCount()).toBe(1);
});

it("disables archive without permission to operate", async () => {
  await using screen = await render(pane({ canOperate: false }));
  await expect.element(screen.getByRole("button", { name: "Archive side chat" })).toBeDisabled();
});
