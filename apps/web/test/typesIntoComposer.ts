import { shouldTypeToFocusComposer } from "../src/components/chat/composerFocusRedirect";

/** Whether a key pressed on `target` would leave it and be typed into the chat composer. */
export function typesIntoComposer(target: Element, key: string, shiftKey = false) {
  let types: boolean | undefined;
  const read = (event: KeyboardEvent) => {
    types = shouldTypeToFocusComposer(event);
  };
  window.addEventListener("keydown", read, { once: true });
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, composed: true }),
  );
  return types;
}
