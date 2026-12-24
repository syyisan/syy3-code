import { expect, it } from "vite-plus/test";

import { shouldPasteToFocusComposer } from "./composerFocusRedirect";

function paste(fill: (data: DataTransfer) => void, target: HTMLElement = document.body) {
  const clipboardData = new DataTransfer();
  fill(clipboardData);
  let taken: boolean | undefined;
  const listener = (event: ClipboardEvent) => {
    taken = shouldPasteToFocusComposer(event);
  };
  window.addEventListener("paste", listener, { capture: true, once: true });
  target.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true }));
  return taken;
}

it("sends pasted text, images and files to a blurred composer, but not an empty clipboard", () => {
  const image = new File(["png"], "image.png", { type: "image/png" });
  const notes = new File(["notes"], "notes.txt", { type: "text/plain" });
  expect(paste((data) => data.setData("text/plain", "hello"))).toBe(true);
  expect(paste((data) => data.items.add(image))).toBe(true);
  expect(paste((data) => data.items.add(notes))).toBe(true);
  expect(paste(() => {})).toBe(false);
});

it("leaves an image pasted into another field alone", () => {
  const input = document.body.appendChild(document.createElement("input"));
  using _input = { [Symbol.dispose]: () => input.remove() };
  const image = new File(["png"], "image.png", { type: "image/png" });
  expect(paste((data) => data.items.add(image), input)).toBe(false);
});
