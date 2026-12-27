import { useEffect, useEffectEvent } from "react";

import { subscribeDocumentReturn } from "~/lib/documentActivity";

// A tab return fires both focus and visibilitychange; one call serves both.
const RETURN_DEBOUNCE_MS = 250;

/** Calls back when the user returns to the window, for what can change outside this one. */
export function useDocumentReturn(enabled: boolean, onReturn: () => void): void {
  const returned = useEffectEvent(onReturn);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the window's focus and visibility
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeDocumentReturn(() => {
      clearTimeout(timer);
      timer = setTimeout(returned, RETURN_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [enabled]);
}
