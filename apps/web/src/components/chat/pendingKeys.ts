import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { PastedKey, PastedKeyPlace } from "./PastedSecretChips";

type Keys = readonly PastedKey[];
const empty: Keys = [];
// Pending values must survive composer remounts but never enter persisted drafts or undo history.
const useKeys = create<ReadonlyMap<string, { draft: string; keys: Keys }>>(() => new Map());

export function usePendingKeyOwners() {
  return useKeys(useShallow((state) => new Set(state.keys())));
}

export function pendingKeyOwners() {
  return useKeys.getState().keys();
}

export function getPendingKeys(owner: string) {
  return useKeys.getState().get(owner)?.keys ?? empty;
}

export function hasPendingKeys(owner: string) {
  return useKeys.getState().has(owner);
}

// Discarding a draft can leave a save in flight and a new key with the same numeric id.
export function isPendingKey(owner: string, key: PastedKey) {
  return useKeys.getState().get(owner)?.keys.includes(key) ?? false;
}

export function appendPendingKeys(current: Keys, incoming: readonly Omit<PastedKey, "id">[]): Keys {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
}

/** Where a pasted line belongs now, while the text on one side of its gap is unchanged; never inside a word. */
export function pastedKeyOffset(place: PastedKeyPlace | undefined, prompt: string): number | null {
  if (place === undefined) return null;
  const { before, after } = place;
  const gaps = [
    ...(prompt === before + after || (before !== "" && prompt.startsWith(before))
      ? [before.length]
      : []),
    ...(after !== "" && prompt.endsWith(after) ? [prompt.length - after.length] : []),
    ...(before === "" && after !== "" && prompt.startsWith(after) ? [0] : []),
  ];
  return gaps.find((at) => !/^\S\S$/.test(prompt.slice(Math.max(at - 1, 0), at + 1))) ?? null;
}

/** Keeps the other keys' gaps, and their order, after one key's line went back into the draft. */
export function movePastedKeyPlaces(
  keys: Keys,
  inserted: { readonly id: number; readonly at: number },
  previous: string,
  prompt: string,
): Keys {
  return keys.map((key) => {
    const offset = pastedKeyOffset(key.place, previous);
    if (key.place === undefined || offset === null) return key;
    const follows = offset > inserted.at || (offset === inserted.at && key.id > inserted.id);
    const at = follows ? offset + prompt.length - previous.length : offset;
    return {
      ...key,
      place: { ...key.place, before: prompt.slice(0, at), after: prompt.slice(at) },
    };
  });
}

export function movePendingKeys(source: string, target: string) {
  const state = useKeys.getState();
  const entry = state.get(source);
  if (!entry || source === target) return false;
  const next = new Map(state);
  next.delete(source);
  next.set(target, {
    draft: target,
    keys: appendPendingKeys(state.get(target)?.keys ?? empty, entry.keys),
  });
  useKeys.setState(next, true);
  return true;
}

export function usePendingKeys(draft: string, owner: string) {
  const keys = useKeys((state) => state.get(owner)?.keys ?? empty);
  const update = (change: (current: Keys) => Keys, target = owner) => {
    useKeys.setState((state) => {
      const next = new Map(state);
      const updated = change(state.get(target)?.keys ?? empty);
      if (updated.length) next.set(target, { draft, keys: updated });
      else next.delete(target);
      return next;
    }, true);
  };
  return [keys, update] as const;
}

export function clearPendingKeysWhere(matches: (draft: string, owner: string) => boolean) {
  const state = useKeys.getState();
  if (state.size)
    useKeys.setState(
      new Map([...state].filter(([owner, entry]) => !matches(entry.draft, owner))),
      true,
    );
}

/** Runs `discard` and holds the keys it removed, in memory only, until one of the two is called. */
export function holdDiscardedKeys(discard: () => void) {
  const previous = useKeys.getState();
  discard();
  const kept = useKeys.getState();
  let removed = [...previous].filter(([owner]) => !kept.has(owner));
  return {
    restore: () => {
      if (removed.length === 0) return;
      const next = new Map(useKeys.getState());
      for (const [owner, entry] of removed) {
        next.set(owner, {
          ...entry,
          keys: appendPendingKeys(entry.keys, next.get(owner)?.keys ?? empty),
        });
      }
      removed = [];
      useKeys.setState(next, true);
    },
    forget: () => {
      removed = [];
    },
  };
}
