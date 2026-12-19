import { useThreadPopoutStore } from "../threadPopoutStore";

/** The main window, and each thread pop-out this page draws into. */
function appWindows(): ReadonlyArray<Window> {
  return [window, ...useThreadPopoutStore.getState().popouts.map((popout) => popout.window)];
}

export const isAnyAppWindowVisible = (): boolean =>
  appWindows().some((view) => view.document.visibilityState === "visible");

export const isAnyAppWindowFocused = (): boolean =>
  appWindows().some((view) => view.document.hasFocus());

/**
 * Runs `attach` for every app window, now and as thread pop-outs open. What it returns runs when
 * that window closes, and for all of them when the returned function is called.
 */
export function watchAppWindows(attach: (view: Window) => () => void): () => void {
  const attached = new Map<Window, () => void>();
  const sync = () => {
    const open = new Set(appWindows());
    for (const [view, detach] of attached) {
      if (open.has(view)) continue;
      attached.delete(view);
      detach();
    }
    for (const view of open) {
      if (!attached.has(view)) attached.set(view, attach(view));
    }
  };
  sync();
  const unsubscribe = useThreadPopoutStore.subscribe((state, previous) => {
    if (state.popouts !== previous.popouts) sync();
  });
  return () => {
    unsubscribe();
    for (const detach of attached.values()) detach();
    attached.clear();
  };
}
