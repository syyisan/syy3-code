import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  previewMiniPlayerSourceKey,
  type PreviewMiniPlayerSource,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deviceEnvironment } from "../../state/device";
import { ChatCanvas } from "../chat/ChatCanvas";
import { ComposerCommandMenuLayer } from "../chat/ComposerCommandMenuLayer";
import { createChatCanvasStore } from "../chat/canvasStore";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { deviceStreamScreenAtom } from "../device/deviceStreamScreen";
import { PopoverCreateHandle } from "../ui/popover";
import { ThreadPreviewMiniPlayer } from "./ThreadPreviewMiniPlayer";
import { useThreadPreviewCanvasSource } from "./threadPreviewMiniPlayerState";

vi.mock(import("../device/DeviceStreamView"), () => ({
  DeviceStreamView: (({ viewId }: { viewId: string }) => (
    <div data-testid="stream" data-view-id={viewId} />
  )) as never,
}));

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const defaultThreadRef = threadRef;
const phone: PreviewMiniPlayerSource = {
  kind: "device",
  hostId: "local",
  deviceId: "phone",
  platform: "ios",
  name: "Phone",
};

function Harness({
  threadRef = defaultThreadRef,
  children,
}: {
  readonly threadRef?: ScopedThreadRef;
  readonly children?: ReactNode;
}) {
  const [store] = useState(createChatCanvasStore);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const preview = useThreadPreviewCanvasSource(threadRef, miniPlayer);
  return (
    <ChatCanvas
      store={store}
      rightPanelOpen={false}
      threadRef={threadRef}
      preview={preview}
      composerOverlayElement={null}
    >
      {miniPlayer ? (
        <ThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
      ) : null}
      {children}
    </ChatCanvas>
  );
}

it("holds its frame through a source change and stops when the gesture is interrupted", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
    </RegistryContext.Provider>,
    { container },
  );
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const handle = (direction: string) =>
    player.querySelector<HTMLElement>(`[data-preview-mini-player-resize="${direction}"]`)!;
  const rect = () => {
    const { left, top, right, bottom } = player.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const point = (target: HTMLElement, type: string, x: number, y: number, buttons: number) =>
    act(() =>
      target.dispatchEvent(
        new PointerEvent(type, {
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
          button: type === "pointermove" ? -1 : 0,
          buttons,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
  const viewId = screen.getByTestId("stream").element().getAttribute("data-view-id")!;
  const portrait = rect();

  // Held without moving while the device rotates: the frame waits for the release.
  await point(handle("northwest"), "pointerdown", portrait.left, portrait.top, 1);
  await act(() =>
    appAtomRegistry.set(deviceStreamScreenAtom(viewId), {
      width: 1_000,
      height: 2_000,
      orientation: "landscape_left",
    }),
  );
  expect(rect()).toEqual(portrait);

  // The release never arrived, so the next buttonless move ends the gesture where it was held.
  await point(handle("northwest"), "pointermove", portrait.left - 200, portrait.top - 200, 0);
  const landscape = rect();
  expect({ right: landscape.right, bottom: landscape.bottom }).toEqual({
    right: portrait.right,
    bottom: portrait.bottom,
  });
  expect(landscape.right - landscape.left).toBe(2 * (landscape.bottom - landscape.top));
  await point(handle("northwest"), "pointermove", portrait.left - 300, portrait.top - 300, 1);
  expect(rect()).toEqual(landscape);

  await point(handle("west"), "pointerdown", landscape.left, landscape.top + 10, 1);
  await act(() => window.dispatchEvent(new Event("blur")));
  await point(handle("west"), "pointermove", landscape.left - 100, landscape.top + 10, 1);
  expect(rect()).toEqual(landscape);
});

it("keeps one stream when switching between threads floating the same device", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  const otherThreadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-2"));
  using _store = {
    [Symbol.dispose]: () => {
      usePreviewMiniPlayerStore.getState().removeThread(threadRef);
      usePreviewMiniPlayerStore.getState().removeThread(otherThreadRef);
    },
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  usePreviewMiniPlayerStore.getState().open(otherThreadRef, phone);
  const harness = (ref: ScopedThreadRef) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness threadRef={ref} />
    </RegistryContext.Provider>
  );
  const container = document.createElement("div");
  container.style.cssText = "display:flex;position:fixed;inset:0;width:1200px;height:800px";
  await using screen = await render(harness(threadRef), { container });
  const viewId = () => screen.getByTestId("stream").element().getAttribute("data-view-id");
  const first = viewId();

  // The stream session is keyed by view, so a new view id reconnects the device.
  await screen.rerender(harness(otherThreadRef));
  expect(viewId()).toBe(first);
});

it("stays clear of the thread details popover and keeps it open when pressed", async () => {
  await page.viewport(900, 700);
  const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-details"));
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(ref),
  };
  const anchor = document.createElement("div");
  // A popover hides once its anchor is out of view, which a zero-height strip at the edge counts as.
  anchor.style.cssText = "position:fixed;top:0;left:0;width:844px;height:1px";
  document.body.append(anchor);
  using _anchor = { [Symbol.dispose]: () => anchor.remove() };
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(ref, "popover", open));
  const players = usePreviewMiniPlayerStore.getState();
  players.open(ref, phone);
  players.move(ref, previewMiniPlayerSourceKey(phone), { x: 844, y: 20 });
  const container = document.createElement("div");
  // Not fixed: its stacking context would hold the player under any popover.
  container.style.cssText = "display:flex;position:absolute;top:0;left:0;width:844px;height:600px";
  const handle = PopoverCreateHandle();
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness threadRef={ref}>
        <ThreadDetailsCard
          threadRef={ref}
          anchor={{ current: anchor }}
          handle={handle}
          contentKey="1"
        >
          {() => <p style={{ height: 300 }}>Changes</p>}
        </ThreadDetailsCard>
      </Harness>
    </RegistryContext.Provider>,
    { container },
  );
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const topmostAtCentre = (element: Element) => {
    const { left, top, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  };
  const before = player.getBoundingClientRect().left;

  await setOpen(true);
  await expect.element(page.getByText("Changes")).toBeVisible();
  const card = document.querySelector("[data-thread-details-card]")!;
  await vi.waitFor(() => {
    expect(topmostAtCentre(card)).toBe(true);
    expect(player.getBoundingClientRect().right).toBeLessThanOrEqual(
      card.getBoundingClientRect().left,
    );
  });
  expect(topmostAtCentre(player)).toBe(true);

  await userEvent.click(screen.getByTestId("stream").element().parentElement!);
  expect(
    selectThreadPanelOpen(
      useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
      ref,
      "popover",
    ),
  ).toBe(true);

  // Too narrow for both side by side: the card is on top, and the player still shows beside it.
  await act(() => {
    anchor.style.width = "390px";
    container.style.width = "390px";
  });
  await vi.waitFor(() => {
    const cardBox = card.getBoundingClientRect();
    const playerBox = player.getBoundingClientRect();
    expect(playerBox.right).toBeGreaterThan(cardBox.left + 20);
    const y = playerBox.top + 40;
    expect(card.contains(document.elementFromPoint(cardBox.left + 20, y))).toBe(true);
    expect(player.contains(document.elementFromPoint(cardBox.left - 20, y))).toBe(true);
  });
  await act(() => {
    anchor.style.width = "844px";
    container.style.width = "844px";
  });

  await setOpen(false);
  await vi.waitFor(() => expect(player.getBoundingClientRect().left).toBe(before));
});

it("paints the composer suggestion menu over the floating player", async () => {
  using _state = vi
    .spyOn(deviceEnvironment, "state")
    .mockReturnValue(Atom.make<AsyncResult.AsyncResult<DeviceServiceState>>(AsyncResult.initial()));
  using _store = {
    [Symbol.dispose]: () => usePreviewMiniPlayerStore.getState().removeThread(threadRef),
  };
  usePreviewMiniPlayerStore.getState().open(threadRef, phone);
  const container = document.createElement("div");
  container.style.cssText = "display:flex;height:100vh";
  const composer = document.createElement("div");
  composer.dataset.chatComposerForm = "true";
  composer.style.cssText =
    "position:fixed;left:0;right:0;bottom:0;height:80px;--chat-composer-drawer-inset:0rem";
  document.body.append(composer);
  using _composer = { [Symbol.dispose]: () => composer.remove() };
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
      <ComposerCommandMenuLayer anchor={composer}>
        <div data-testid="menu" style={{ height: 600 }} />
      </ComposerCommandMenuLayer>
    </RegistryContext.Provider>,
    { container },
  );
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const menu = document.querySelector<HTMLElement>("[data-testid=menu]")!;
  const a = player.getBoundingClientRect();
  const b = menu.getBoundingClientRect();
  const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
  const y = (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2;
  expect(x).toBeLessThan(Math.min(a.right, b.right));
  expect(menu.contains(document.elementFromPoint(x, y))).toBe(true);
});
