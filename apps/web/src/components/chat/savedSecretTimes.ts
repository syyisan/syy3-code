import { SECRET_TTL_MS } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useNowAfterDeadlines } from "../../hooks/useDeadline";
import { useLocalStorage, writeLocalStorageValue } from "../../hooks/useLocalStorage";

// Drafts and the stash live in this browser's storage, so the times of their keys do too: file
// paths and dates, never values.
const STORAGE_KEY = "t3code:saved-secret-times:v1";
const MAX_FILES = 200;
const Times = Schema.Record(Schema.String, Schema.Number);
const NO_TIMES: typeof Times.Type = {};

export function recordSavedSecret(file: string, savedAt: number): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (times) =>
      Object.fromEntries(
        Object.entries({ ...times, [file]: savedAt })
          .sort(([, left], [, right]) => right - left)
          .slice(0, MAX_FILES),
      ),
    NO_TIMES,
    Times,
    { keepRejected: true },
  );
}

/** Whether the server has deleted any of `files` by now. A file saved elsewhere is not known. */
export function useSavedSecretExpired(files: readonly string[]): boolean {
  const [times] = useLocalStorage(STORAGE_KEY, NO_TIMES, Times);
  const deadlines = files.flatMap((file) => {
    const savedAt = times[file];
    return savedAt === undefined ? [] : [savedAt + SECRET_TTL_MS];
  });
  const now = useNowAfterDeadlines(deadlines);
  return deadlines.some((deadline) => deadline <= now);
}
