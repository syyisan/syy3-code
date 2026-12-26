import { useState } from "react";

import { ScopedViewState, useRetainedViewState } from "~/lib/scopedViewState";

// Session-only: what was opened or closed by hand in one pull request or issue. Switching
// right-panel tabs or threads unmounts the panel, which comes back as it was left.
const disclosuresByViewKey = new ScopedViewState<Map<string, boolean>>();

/** Keeps a mounted view's disclosures; each view calls this once with the key its parts use. */
export function useRetainedDisclosures(viewKey: string | null): void {
  useRetainedViewState(disclosuresByViewKey, viewKey);
}

export function savedDisclosure(viewKey: string, id: string): boolean | undefined {
  return disclosuresByViewKey.get(viewKey)?.get(id);
}

export function saveDisclosure(viewKey: string, id: string, open: boolean): void {
  const saved = disclosuresByViewKey.get(viewKey) ?? new Map<string, boolean>();
  disclosuresByViewKey.set(viewKey, saved.set(id, open));
}

/** Open state that survives a remount. Mount it with a `key` that changes with `viewKey` and `id`. */
export function useSavedDisclosure(viewKey: string, id: string) {
  const [open, setOpenState] = useState(() => savedDisclosure(viewKey, id) ?? false);
  const setOpen = (next: boolean) => {
    saveDisclosure(viewKey, id, next);
    setOpenState(next);
  };
  return [open, setOpen] as const;
}
