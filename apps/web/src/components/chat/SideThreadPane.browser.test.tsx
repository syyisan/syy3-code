import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  archive: vi.fn(),
  confirm: vi.fn(),
  confirmThreadArchive: false,
  canOperate: true,
  deleted: false,
  latestUserMessageAt: "2026-12-19T00:00:00.000Z" as string | null,
  config: undefined as unknown,
  projection: null as unknown,
}));

const lineage = vi.hoisted(() => ({
  sideChat: true,
  parentThreadId: "parent",
  relationshipToParent: "fork",
}));
vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => state.config) as never,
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
  useQuietThreadShell: (() =>
    state.deleted
      ? null
      : {
          id: "side",
          title: "Side chat title",
          lineage,
          source: { lineage },
          latestUserMessageAt: state.latestUserMessageAt,
          runtime: null,
          deletedAt: null,
        }) as never,
  useQuietThreadProjection: (() => state.projection) as never,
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
  useEnvironmentThread: (() => ({
    status: state.deleted ? "deleted" : "live",
    data: Option.none(),
    error: Option.none(),
  })) as never,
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
  useThreadLoadFailure: (() => null) as never,
}));
vi.mock(import("../ChatView"), () => ({
  default: (() => <textarea aria-label="Side composer" />) as never,
}));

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

function pane(
  options: {
    confirmArchive?: boolean;
    canOperate?: boolean;
    /** Runs of a loaded side chat on a server that can promote it. */
    runs?: ReadonlyArray<{ status: string }>;
  } = {},
) {
  state.config =
    options.runs && ({ environment: { capabilities: { promoteSideChat: true } } } as unknown);
  state.projection = options.runs ? { projection: { runs: options.runs } } : null;
  state.archive.mockReset();
  state.confirm.mockReset();
  state.confirmThreadArchive = options.confirmArchive ?? false;
  state.canOperate = options.canOperate ?? true;
  state.deleted = false;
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

it.each([
  { name: "enables it once every run ended", runs: ["failed", "completed"], enabled: true },
  // The shell reports the failed run, so only the runs show the queue behind it.
  { name: "disables it while a queue is held", runs: ["failed", "queued"], enabled: false },
])("promotion $name", async ({ runs, enabled }) => {
  await using screen = await render(pane({ runs: runs.map((status) => ({ status })) }));
  const promote = expect.element(screen.getByRole("button", { name: "Promote to thread" }));
  await (enabled ? promote.toBeEnabled() : promote.toBeDisabled());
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

it("keeps focus in the pane when its side chat is deleted while typing, and when it returns", async () => {
  await using screen = await render(pane());
  const shown = async (deleted: boolean) => {
    const element = pane();
    state.deleted = deleted;
    await screen.rerender(element);
  };
  await screen.getByRole("textbox", { name: "Side composer" }).fill("Half a sent");
  await shown(true);
  await expect.element(screen.getByText("This side chat was deleted.")).toBeVisible();
  const sidePane = screen.getByTestId("side-thread-pane").element();
  await vi.waitFor(() => expect(document.activeElement).toBe(sidePane));
  await shown(false);
  await expect.element(screen.getByRole("textbox", { name: "Side composer" })).toBeVisible();
  expect(document.activeElement).toBe(sidePane);
});

it("leaves focus outside the pane alone when its side chat is deleted", async () => {
  const outside = document.createElement("textarea");
  document.body.append(outside);
  using _outside = { [Symbol.dispose]: () => outside.remove() };
  await using screen = await render(pane());
  outside.focus();
  const element = pane();
  state.deleted = true;
  await screen.rerender(element);
  await expect.element(screen.getByText("This side chat was deleted.")).toBeVisible();
  expect(document.activeElement).toBe(outside);
});
