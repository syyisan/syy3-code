import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

import { OwnerWindowContext } from "../src/lib/ownerWindow";
import { type ThreadPopout, useThreadPopoutStore } from "../src/threadPopoutStore";

export interface TestPopout extends Disposable {
  readonly window: Window & typeof globalThis;
  readonly document: Document;
  /** Draws `ui` in the pop-out, as `ThreadPopoutHost` draws its chat. */
  readonly draw: (ui: ReactNode) => ReactNode;
  /** Takes the pop-out off the store's list, as closing its window does. */
  readonly close: () => void;
}

/** A second window the store lists as a thread pop-out: `using popout = openTestPopout()`. */
export function openTestPopout(): TestPopout {
  const frame = document.createElement("iframe");
  frame.style.cssText = "width: 640px; height: 480px; border: 0;";
  document.body.append(frame);
  const child = frame.contentDocument!;
  const view = frame.contentWindow as Window & typeof globalThis;
  // The app makes a pop-out's nodes with the main document; see `makeNodesWithThisDocument`.
  Object.defineProperties(child, {
    createElement: { value: document.createElement.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
  });
  for (const style of document.head.querySelectorAll("style")) {
    child.head.append(child.importNode(style, true));
  }
  const popout = {
    key: "test-popout",
    name: "test-popout",
    threadRef: {
      environmentId: EnvironmentId.make("environment"),
      threadId: ThreadId.make("thread"),
    },
    window: view,
  } as unknown as ThreadPopout;
  useThreadPopoutStore.setState((state) => ({ popouts: [...state.popouts, popout] }));
  const close = () =>
    useThreadPopoutStore.setState((state) => ({
      popouts: state.popouts.filter((entry) => entry !== popout),
    }));
  return {
    window: view,
    document: child,
    draw: (ui) =>
      createPortal(<OwnerWindowContext value={view}>{ui}</OwnerWindowContext>, child.body),
    close,
    [Symbol.dispose]() {
      close();
      frame.remove();
    },
  };
}
