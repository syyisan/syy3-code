import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { trackPenPresses } from "~/lib/pressPointer";
import { act, render } from "../../../test/render";
import { openTestPopout } from "../../../test/popoutWindow";
import { ColorSaturationValuePlane } from "./color-picker";

const mouse = { pointerId: 1, pointerType: "mouse" };
const pen = { pointerId: 2, pointerType: "pen" };

function dispatch(target: Element, type: string, init: PointerEventInit) {
  const View = target.ownerDocument.defaultView as typeof globalThis;
  return act(() => {
    target.dispatchEvent(
      new View.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }),
    );
  });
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

function colorPlane(onChange: () => void) {
  return (
    <ColorSaturationValuePlane
      label="Accent"
      value={{ h: 200, s: 0.5, v: 0.5 }}
      onChange={onChange}
    />
  );
}

function finder(plane: Element) {
  const bounds = plane.getBoundingClientRect();
  return (x: number) => ({ clientX: bounds.left + x, clientY: bounds.top + 10 });
}

describe("color picker drag", () => {
  it("follows a mouse press whose moves arrive as a pen, as on WSLg", async () => {
    using _capture = stubCapture();
    const onChange = vi.fn();
    await using screen = await render(colorPlane(onChange));
    const plane = screen.container.querySelector("[role=group]")!;
    const at = finder(plane);

    await dispatch(plane, "pointerdown", { ...mouse, buttons: 1, ...at(10) });
    await dispatch(plane, "pointermove", { ...pen, buttons: 1, ...at(40) });
    expect(onChange).toHaveBeenCalledTimes(2);
    await dispatch(plane, "pointerup", { ...mouse, buttons: 0, ...at(40) });
    await dispatch(plane, "pointermove", { ...pen, buttons: 1, ...at(60) });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("follows it in a thread pop-out", async () => {
    using _capture = stubCapture();
    using popout = openTestPopout();
    trackPenPresses(popout.document);
    const onChange = vi.fn();
    await using _screen = await render(popout.draw(colorPlane(onChange)));
    const plane = popout.document.querySelector("[role=group]")!;
    const at = finder(plane);

    await dispatch(plane, "pointerdown", { ...mouse, buttons: 1, ...at(10) });
    await dispatch(plane, "pointermove", { ...pen, buttons: 1, ...at(40) });

    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("keeps ignoring other touches and pens during a touch drag", async () => {
    using _capture = stubCapture();
    const onChange = vi.fn();
    await using screen = await render(colorPlane(onChange));
    const plane = screen.container.querySelector("[role=group]")!;
    const at = finder(plane);
    const touch = { pointerId: 3, pointerType: "touch", buttons: 1 };

    await dispatch(plane, "pointerdown", { ...touch, ...at(10) });
    await dispatch(plane, "pointermove", { ...touch, ...at(30) });
    await dispatch(plane, "pointermove", { ...touch, pointerId: 4, ...at(50) });
    await dispatch(plane, "pointermove", { ...pen, buttons: 1, ...at(70) });

    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
