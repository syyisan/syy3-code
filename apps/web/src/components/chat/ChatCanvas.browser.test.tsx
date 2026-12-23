import { use, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import "../../index.css";
import { act, render } from "../../../test/render";
import { createChatCanvasStore } from "./canvasStore";
import { ChatCanvas } from "./ChatCanvas";
import { ChatCanvasTimelineContext, useChatCanvas } from "./ChatCanvasContext";
import type { ChatCanvasPreview } from "./chatCanvasLayout";

const floating = (y: number): ChatCanvasPreview => ({
  key: "browser:one",
  width: 320,
  position: { x: 100, y },
  source: { width: 1600, height: 1000 },
  lastInteraction: "drag",
});

it("reaches the timeline with a preview's inset, but not with a taller composer", async () => {
  const insets: Array<number | null> = [];
  const store = createChatCanvasStore();
  const overlay = document.createElement("div");
  overlay.style.height = "80px";
  document.body.append(overlay);
  using _overlay = { [Symbol.dispose]: () => overlay.remove() };
  let frameTop = 0;
  function Timeline() {
    insets.push(use(ChatCanvasTimelineContext)!.previewEndInset);
    return null;
  }
  function Frame() {
    const canvas = useChatCanvas()!;
    frameTop = canvas.layout.frame?.y ?? 0;
    return null;
  }
  // The timeline's element stays the same across canvas renders, as ChatView's memoized one does.
  const children = (
    <>
      <Timeline />
      <Frame />
    </>
  );
  let show!: (preview: ChatCanvasPreview | null) => void;
  function Host() {
    const [preview, setPreview] = useState<ChatCanvasPreview | null>(null);
    show = setPreview;
    return (
      <div style={{ display: "flex", width: 700, height: 600 }}>
        <ChatCanvas
          store={store}
          threadRef={null}
          preview={preview}
          composerOverlayElement={overlay}
          rightPanelOpen={false}
        >
          {children}
        </ChatCanvas>
      </div>
    );
  }
  await using _screen = await render(<Host />, { router: false }); // Reads no route.
  await vi.waitFor(() => expect(store.getState().measurements.composerHeight).toBe(80));
  expect(insets.at(-1)).toBeNull();

  const before = insets.length;
  overlay.style.height = "140px";
  await vi.waitFor(() => expect(store.getState().measurements.composerHeight).toBe(140));
  await act(() => {});
  expect(insets).toHaveLength(before);

  await act(() => show(floating(320)));
  expect(frameTop).toBeGreaterThan(200);
  expect(insets.at(-1)).toBe(Math.ceil(600 - frameTop));
  await act(() => show(floating(0)));
  expect(insets.at(-1)).toBeNull();
});
