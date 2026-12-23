import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const KEY_PREFIX = "t3code:file-draft:v1:";
// A normal save lands within a second, so its text never reaches storage.
const STORE_DELAY_MS = 1_000;
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
// localStorage holds about 5M characters for the whole app; message drafts need the rest.
// One editable file (1 MiB) always fits.
const MAX_STORED_CHARS = 2_500_000;

const StoredFileDraft = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  relativePath: Schema.String,
  contents: Schema.String,
  replaces: Schema.Array(Schema.String),
  changedOnDisk: Schema.Boolean,
  storedAt: Schema.Number,
});
export type FileDraft = Omit<typeof StoredFileDraft.Type, "storedAt">;
type FileDraftTarget = Pick<FileDraft, "environmentId" | "cwd" | "relativePath">;

const StoredFileDraftJson = Schema.fromJsonString(StoredFileDraft);
const decodeDraft = Schema.decodeUnknownSync(StoredFileDraftJson);
const encodeDraft = Schema.encodeSync(StoredFileDraftJson);

const draftKey = ({ environmentId, cwd, relativePath }: FileDraftTarget) =>
  `${KEY_PREFIX}${JSON.stringify([environmentId, cwd, relativePath])}`;

/** Keeps file edits that are not saved yet, so they outlive the page. One page at a time may use it. */
function createFileDraftStorage(storage: Storage, writeToDisk: () => void) {
  const waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; store: () => void }>();

  const storedKeys = () =>
    Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
      (key) => key !== null && key.startsWith(KEY_PREFIX),
    ) as string[];

  const remove = (key: string) => {
    clearTimeout(waiting.get(key)?.timer);
    waiting.delete(key);
    try {
      if (storage.getItem(key) === null) return;
      storage.removeItem(key);
      writeToDisk();
    } catch (error) {
      console.error("[FILE-DRAFTS] Could not remove a stored draft.", error);
    }
  };

  const store = (key: string, draft: FileDraft) => {
    try {
      const value = encodeDraft({ ...draft, storedAt: Date.now() });
      const others = storedKeys().filter((other) => other !== key);
      const used = others.reduce((sum, other) => sum + (storage.getItem(other)?.length ?? 0), 0);
      if (used + value.length > MAX_STORED_CHARS) throw new Error("Stored drafts are full.");
      storage.setItem(key, value);
      writeToDisk();
    } catch (error) {
      console.error("[FILE-DRAFTS] Could not store an unsaved file.", error);
    }
  };

  /** Drops drafts that are unreadable or too old to be wanted, since they may hold secrets. */
  const load = (): FileDraft[] => {
    const drafts: FileDraft[] = [];
    for (const key of storedKeys()) {
      try {
        const { storedAt, ...draft } = decodeDraft(storage.getItem(key));
        if (Date.now() - storedAt < MAX_AGE_MS) drafts.push(draft);
        else remove(key);
      } catch {
        remove(key);
      }
    }
    return drafts;
  };

  return {
    load,
    /** Stores what `read` returns unless the draft is forgotten first. Typing does not postpone it. */
    keep(target: FileDraftTarget, read: () => FileDraft | null): void {
      const key = draftKey(target);
      if (waiting.has(key)) return;
      const storeNow = () => {
        clearTimeout(waiting.get(key)?.timer);
        waiting.delete(key);
        const draft = read();
        if (draft !== null) store(key, draft);
      };
      waiting.set(key, { timer: setTimeout(storeNow, STORE_DELAY_MS), store: storeNow });
    },
    forget(target: FileDraftTarget): void {
      remove(draftKey(target));
    },
    /** Stores every waiting draft at once, for a page that is going away. */
    flush(): void {
      for (const { store: storeNow } of waiting.values()) storeNow();
    },
    clearEnvironment(environmentId: EnvironmentId): void {
      const prefix = `${KEY_PREFIX}[${JSON.stringify(environmentId)},`;
      for (const key of new Set([...storedKeys(), ...waiting.keys()])) {
        if (key.startsWith(prefix)) remove(key);
      }
    },
  };
}

/**
 * Desktop only: there one page owns the storage, and nothing can ask before the window closes,
 * the app quits or an update restarts it. A browser tab asks, and may share its profile.
 */
export const fileDraftStorage =
  typeof window !== "undefined" && window.desktopBridge !== undefined
    ? createFileDraftStorage(window.localStorage, () => {
        window.desktopBridge?.flushLocalStorage?.().catch(() => {});
      })
    : null;

if (fileDraftStorage) {
  // Drops old drafts at each start, also when nobody opens a file.
  fileDraftStorage.load();
  // Not pagehide: when the app quits, the process can be gone before that write arrives.
  window.addEventListener("beforeunload", () => fileDraftStorage.flush());
}
