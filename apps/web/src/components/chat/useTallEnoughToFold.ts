import { useLayoutEffect, useRef, useState } from "react";

import { observeResize } from "~/lib/observeResize";

// The folds clip with `max-h-44`, which is 11rem.
const FOLDED_HEIGHT_REM = 11;

/**
 * Put `ref` on the unclipped content inside a fold. `tallEnough` is true when that content is at
 * least twice the folded height, so opening a fold always at least doubles what was on screen.
 * Pictures inside the text do not count: a few short lines around two of them stay in view.
 */
export function useTallEnoughToFold(enabled = true) {
  const ref = useRef<HTMLDivElement>(null);
  const [tallEnough, setTallEnough] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the fold depends on the rendered height, which only the DOM knows
  useLayoutEffect(() => {
    const content = ref.current;
    if (!enabled || !content) return;
    // The observer reports after the browser's own layout and flushes before paint, so the first
    // frame is already folded. Measuring here instead would force a layout mid-commit.
    return observeResize(content, (entries) => {
      const height = entries.at(-1)?.borderBoxSize[0]?.blockSize ?? content.offsetHeight;
      const pictures = [...content.querySelectorAll("[data-context-images]")].reduce(
        (total, group) => total + group.getBoundingClientRect().height,
        0,
      );
      const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setTallEnough(height - pictures >= FOLDED_HEIGHT_REM * 2 * remPx);
    });
  }, [enabled]);
  return { ref, tallEnough: enabled && tallEnough };
}
