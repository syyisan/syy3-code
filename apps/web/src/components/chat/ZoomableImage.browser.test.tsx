import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { ZoomableImage } from "./ZoomableImage";

const mouse = { pointerId: 1, pointerType: "mouse" };

function dispatch(target: Element, type: string, init: PointerEventInit) {
  return act(() => {
    target.dispatchEvent(
      new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }),
    );
  });
}

describe("zoomable image drag", () => {
  async function zoomedViewport() {
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 1200;
    // The dialog sets the width the viewer may take; past it the zoomed image scrolls.
    const container = document.createElement("div");
    container.style.setProperty("--media-width", "400px");
    const screen = await render(
      <ZoomableImage src={canvas.toDataURL()} name="large.png" onError={() => {}} />,
      { router: false, container },
    );
    const viewportLocator = screen.getByRole("region", { name: "large.png, zoomable image" });
    const viewport = viewportLocator.element() as HTMLElement;
    const image = screen.getByRole("img", { name: "large.png" }).element() as HTMLElement;
    await vi.waitFor(() => expect(image.style.width).not.toBe(""));
    await userEvent.keyboard("{Control>}");
    await userEvent.wheel(viewportLocator, { delta: { y: -200 } });
    await userEvent.keyboard("{/Control}");
    await vi.waitFor(() => expect(viewport.scrollWidth).toBeGreaterThan(viewport.clientWidth));
    viewport.scrollLeft = 200;
    return { screen, viewport };
  }

  // Synthetic pointers are not active, so the browser would refuse to capture them.
  function stubCapture() {
    const stack = new DisposableStack();
    for (const method of ["setPointerCapture", "releasePointerCapture"] as const) {
      const spy = vi.spyOn(Element.prototype, method).mockImplementation(() => {});
      stack.defer(() => spy.mockRestore());
    }
    return stack;
  }

  it.each([
    ["a steady mouse", mouse],
    ["WSLg's pen moves", { pointerId: 2, pointerType: "pen" }],
  ])("pans a zoomed image by dragging with %s", async (_, move) => {
    using _capture = stubCapture();
    const { screen, viewport } = await zoomedViewport();
    await using _screen = screen;
    const bounds = viewport.getBoundingClientRect();
    const start = { clientX: bounds.left + 50, clientY: bounds.top + 50 };

    await dispatch(viewport, "pointerdown", { ...mouse, buttons: 1, ...start });
    await dispatch(viewport, "pointermove", {
      ...move,
      buttons: 1,
      clientX: start.clientX - 30,
      clientY: start.clientY,
    });

    expect(viewport.scrollLeft).toBe(230);
    await dispatch(viewport, "pointerup", { ...mouse, buttons: 0, ...start });
  });

  it("does not pan with a different touch", async () => {
    using _capture = stubCapture();
    const { screen, viewport } = await zoomedViewport();
    await using _screen = screen;
    const bounds = viewport.getBoundingClientRect();
    const start = { clientX: bounds.left + 50, clientY: bounds.top + 50 };

    await dispatch(viewport, "pointerdown", { ...mouse, buttons: 1, ...start });
    await dispatch(viewport, "pointermove", {
      pointerId: 3,
      pointerType: "touch",
      buttons: 1,
      clientX: start.clientX - 30,
      clientY: start.clientY,
    });

    expect(viewport.scrollLeft).toBe(200);
    await dispatch(viewport, "pointerup", { ...mouse, buttons: 0, ...start });
  });
});
