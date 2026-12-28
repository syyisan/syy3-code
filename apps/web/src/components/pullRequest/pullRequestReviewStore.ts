import { type PullRequestRef, PullRequestReviewCommentDraft } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";
import { persist, type PersistStorage } from "zustand/middleware";

import { subscribeLocalStorageKey } from "../../hooks/useLocalStorage";
import { randomUUID } from "../../lib/utils";

export type PendingReviewComment = PullRequestReviewCommentDraft & {
  readonly id: string;
  /** The head its lines were read on. Drafts saved by older builds have none. */
  readonly headSha?: string | undefined;
};

// Content-derived ids can collide across comments, and a counter restarts below persisted ids.
export function nextPendingReviewCommentId(): string {
  return `pending-review-comment-${randomUUID()}`;
}

export function pullRequestReviewKey(reference: PullRequestRef): string {
  return JSON.stringify([
    reference.projectId,
    reference.host?.toLowerCase() ?? null,
    reference.repository.toLowerCase(),
    reference.number,
  ]);
}

interface PullRequestReviewStoreState {
  readonly drafts: Readonly<Record<string, ReadonlyArray<PendingReviewComment>>>;
  readonly commentBodies: Readonly<Record<string, string>>;
  readonly summaries: Readonly<Record<string, string>>;
  readonly addComment: (key: string, comment: PendingReviewComment) => void;
  readonly removeComment: (key: string, commentId: string) => void;
  readonly removeComments: (key: string, commentIds: ReadonlyArray<string>) => void;
  readonly moveComments: (key: string, commentIds: ReadonlyArray<string>, headSha: string) => void;
  readonly clear: (key: string) => void;
  readonly setCommentBody: (key: string, body: string) => void;
  readonly clearCommentBody: (key: string, submittedBody: string) => void;
  readonly setSummary: (key: string, body: string) => void;
  readonly clearSummary: (key: string, submittedBody: string) => void;
}

const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const isCommentDraft = Schema.is(PullRequestReviewCommentDraft);
const isPendingComment = (entry: unknown): entry is PendingReviewComment =>
  isCommentDraft(entry) && typeof (entry as { id?: unknown }).id === "string";

type PersistedReviewDrafts = Pick<
  PullRequestReviewStoreState,
  "drafts" | "summaries" | "commentBodies"
>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const FIELDS = ["drafts", "summaries", "commentBodies"] as const;

function restoreReviewDrafts(persisted: unknown) {
  const candidate = isRecord(persisted) ? persisted : {};
  const unrestored: Record<string, unknown> = {};
  const entries = (field: (typeof FIELDS)[number]) => {
    const value = candidate[field];
    if (isRecord(value)) return Object.entries(value);
    if (value !== undefined) unrestored[field] = value;
    return [];
  };
  const setAside = (field: string, key: string, value: unknown) => {
    unrestored[field] = { ...(unrestored[field] as object | undefined), [key]: value };
  };
  const drafts: Record<string, ReadonlyArray<PendingReviewComment>> = {};
  for (const [key, comments] of entries("drafts")) {
    if (!Array.isArray(comments)) {
      setAside("drafts", key, comments);
      continue;
    }
    const valid = comments.filter(isPendingComment);
    if (valid.length > 0) drafts[key] = valid;
    if (valid.length < comments.length) {
      setAside(
        "drafts",
        key,
        comments.filter((entry) => !isPendingComment(entry)),
      );
    }
  }
  const strings = (field: "summaries" | "commentBodies") => {
    const bodies: Record<string, string> = {};
    for (const [key, body] of entries(field)) {
      if (typeof body === "string") bodies[key] = body;
      else setAside(field, key, body);
    }
    return bodies;
  };
  const restored: PersistedReviewDrafts = {
    drafts,
    summaries: strings("summaries"),
    commentBodies: strings("commentBodies"),
  };
  return { restored, unrestored };
}

function browserStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** Joins what both tabs wrote; each keystroke in the other tab replaces only its own part. */
function mergeText(base = "", mine = "", theirs = "") {
  if (theirs === base) return mine;
  if (mine === base || theirs.startsWith(mine)) return theirs;
  if (base && mine.startsWith(`${base}\n\n`)) {
    const added = mine.slice(base.length + 2);
    return theirs ? `${theirs}\n\n${added}` : added;
  }
  return mine.startsWith(theirs) ? mine : `${theirs}\n\n${mine}`;
}

/** A comment never changes under its id, so only added and removed ids count. */
function mergeComments(
  base: ReadonlyArray<PendingReviewComment> = EMPTY,
  mine: ReadonlyArray<PendingReviewComment> = EMPTY,
  theirs: ReadonlyArray<PendingReviewComment> = EMPTY,
) {
  const has = (comments: ReadonlyArray<PendingReviewComment>, id: string) =>
    comments.some((comment) => comment.id === id);
  return [
    ...theirs.filter(({ id }) => has(mine, id) || !has(base, id)),
    ...mine.filter(({ id }) => !has(theirs, id) && !has(base, id)),
  ];
}

function mergeEntries<T extends { readonly length: number }>(
  base: Readonly<Record<string, T>>,
  mine: Readonly<Record<string, T>>,
  theirs: Readonly<Record<string, T>>,
  merge: (base?: T, mine?: T, theirs?: T) => T,
) {
  return Object.fromEntries(
    [...new Set([...Object.keys(theirs), ...Object.keys(mine)])]
      .map((key) => [key, merge(base[key], mine[key], theirs[key])] as const)
      .filter(([, value]) => value.length > 0),
  );
}

/**
 * Merges the drafts this tab could not save with what another tab saved since `base`. A draft only
 * one tab changed takes that change. One both changed keeps both: every added comment, and the
 * other tab's text followed by this tab's. An edit wins over a removal.
 */
function mergeReviewDrafts(
  base: PersistedReviewDrafts,
  mine: PersistedReviewDrafts,
  theirs: PersistedReviewDrafts,
): PersistedReviewDrafts {
  return {
    drafts: mergeEntries(base.drafts, mine.drafts, theirs.drafts, mergeComments),
    summaries: mergeEntries(base.summaries, mine.summaries, theirs.summaries, mergeText),
    commentBodies: mergeEntries(
      base.commentBodies,
      mine.commentBodies,
      theirs.commentBodies,
      mergeText,
    ),
  };
}

const storage = browserStorage();

// Drafts for every PR share one stored value. What this build cannot restore from it is appended
// to `state.unrestored` and written back by each save in the same setItem, so a save never erases
// it, an edit at the same key cannot replace it, and no second storage key is needed.
const NOTHING_CARRIED: Record<string, unknown> = { version: 0 };
let carried = NOTHING_CARRIED;

const NO_DRAFTS: PersistedReviewDrafts = { drafts: {}, summaries: {}, commentBodies: {} };
// The stored value as this tab last read or wrote it.
let saved: { readonly raw: string | null; readonly state: PersistedReviewDrafts } = {
  raw: null,
  state: NO_DRAFTS,
};
// Drafts the browser refused to store, such as over its quota; the next save retries them.
let unsaved: PersistedReviewDrafts | undefined;

function readReviewDrafts(raw: string | null) {
  carried = NOTHING_CARRIED;
  if (raw === null) return NO_DRAFTS;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {}
  // Like zustand's own reader, only a numeric version other than ours marks another format.
  const ours = isRecord(value) && (typeof value.version !== "number" || value.version === 0);
  const state = ours && isRecord(value) ? value.state : undefined;
  if (!isRecord(value) || !isRecord(state)) {
    carried = { version: 0, state: { unrestored: [raw] } };
    return NO_DRAFTS;
  }
  const { restored, unrestored } = restoreReviewDrafts(state);
  const earlier =
    state.unrestored === undefined
      ? []
      : Array.isArray(state.unrestored)
        ? state.unrestored
        : [state.unrestored];
  const list = Object.keys(unrestored).length > 0 ? [...earlier, unrestored] : earlier;
  carried = {
    version: 0,
    ...value,
    state: { ...state, ...(list.length > 0 ? { unrestored: list } : {}) },
  };
  return restored;
}

function writeReviewDrafts(state: PersistedReviewDrafts) {
  return JSON.stringify({
    ...carried,
    state: { ...(carried.state as object | undefined), ...state },
  });
}

const reviewDraftStorage: PersistStorage<PersistedReviewDrafts> = {
  getItem: (name) => {
    try {
      const raw = storage?.getItem(name) ?? null;
      const base = saved.state;
      saved = { raw, state: readReviewDrafts(raw) };
      if (unsaved) unsaved = mergeReviewDrafts(base, unsaved, saved.state);
    } catch {}
    return { state: unsaved ?? saved.state, version: 0 };
  },
  setItem: (name, { state }) => {
    unsaved = state;
    if (!storage) return;
    try {
      // Another tab saved and its storage event is still on the way; this merges it into `unsaved`.
      if (storage.getItem(name) !== saved.raw) {
        void usePullRequestReviewStore.persist.rehydrate();
      }
      const raw = writeReviewDrafts(unsaved);
      storage.setItem(name, raw);
      saved = { raw, state: unsaved };
      unsaved = undefined;
    } catch {}
  },
  removeItem: (name) => {
    carried = NOTHING_CARRIED;
    saved = { raw: null, state: NO_DRAFTS };
    unsaved = undefined;
    try {
      storage?.removeItem(name);
    } catch {}
  },
};

export const usePullRequestReviewStore = create<PullRequestReviewStoreState>()(
  persist(
    (set) => ({
      drafts: {},
      commentBodies: {},
      summaries: {},
      addComment: (key, comment) =>
        set((state) => ({
          drafts: { ...state.drafts, [key]: [...(state.drafts[key] ?? EMPTY), comment] },
        })),
      removeComment: (key, commentId) =>
        set((state) => {
          const remaining = (state.drafts[key] ?? EMPTY).filter((entry) => entry.id !== commentId);
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      removeComments: (key, commentIds) =>
        set((state) => {
          const submitted = new Set(commentIds);
          const remaining = (state.drafts[key] ?? EMPTY).filter(
            (entry) => !submitted.has(entry.id),
          );
          if (remaining.length > 0) return { drafts: { ...state.drafts, [key]: remaining } };
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      moveComments: (key, commentIds, headSha) =>
        set((state) => {
          const comments = state.drafts[key];
          if (comments === undefined) return state;
          const moved = new Set(commentIds);
          // Another tab merges by id, so a changed comment needs a new one.
          const next = comments.map((entry) =>
            moved.has(entry.id) ? { ...entry, id: nextPendingReviewCommentId(), headSha } : entry,
          );
          return { drafts: { ...state.drafts, [key]: next } };
        }),
      clear: (key) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.drafts;
          return { drafts: rest };
        }),
      setCommentBody: (key, body) =>
        set((state) => {
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: body.length > 0 ? { ...rest, [key]: body } : rest };
        }),
      clearCommentBody: (key, submittedBody) =>
        set((state) => {
          // A form opened again while the post was in flight is editable; keep its edits.
          if (state.commentBodies[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.commentBodies;
          return { commentBodies: rest };
        }),
      setSummary: (key, body) =>
        set((state) => ({ summaries: { ...state.summaries, [key]: body } })),
      clearSummary: (key, submittedBody) =>
        set((state) => {
          // Keep summary edits made during submission; the textarea stays editable.
          if (state.summaries[key] !== submittedBody) return state;
          const { [key]: _removed, ...rest } = state.summaries;
          return { summaries: rest };
        }),
    }),
    {
      name: "t3code:pull-request-review-drafts:v1",
      storage: reviewDraftStorage,
      partialize: ({ drafts, summaries, commentBodies }) => ({ drafts, summaries, commentBodies }),
      merge: (persisted, current) => ({ ...current, ...restoreReviewDrafts(persisted).restored }),
    },
  ),
);

const storageKey = usePullRequestReviewStore.persist?.getOptions().name;
if (typeof window !== "undefined" && storageKey) {
  const unsubscribe = subscribeLocalStorageKey(storageKey, () => {
    void usePullRequestReviewStore.persist?.rehydrate();
  });
  import.meta.hot?.dispose(unsubscribe);
}

export function usePendingReviewComments(
  reference: PullRequestRef,
): ReadonlyArray<PendingReviewComment> {
  return usePullRequestReviewStore(
    (store) => store.drafts[pullRequestReviewKey(reference)] ?? EMPTY,
  );
}
