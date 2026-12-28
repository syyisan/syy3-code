import * as Schema from "effect/Schema";
import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { randomUUID } from "~/lib/utils";

/**
 * Books whose drawing began and never finished. The mark is written before the drawing starts, so
 * it is still there after a freeze or a crash that ended the app, and restored tabs can leave the
 * book closed instead of freezing at every start.
 */
const KEY = "t3code:epub-unfinished:v2";
const Marks = Schema.Array(
  Schema.Struct({ book: Schema.String, owner: Schema.String, at: Schema.Number }),
);
const MAX_BOOKS = 50;
/** A window at work renews its marks every second. One that froze or ended does not. */
const FRESH_MS = 3_000;

/** Survives a reload, so a window that crashed while drawing knows its own mark again. */
function readOwner() {
  const key = "t3code:epub-window";
  try {
    const owner = sessionStorage.getItem(key) ?? randomUUID();
    sessionStorage.setItem(key, owner);
    return owner;
  } catch {
    return randomUUID();
  }
}
let owner: string | undefined;

export const hasUnfinishedMark = (book: string) =>
  readLocalStorageValue(KEY, [], Marks).some((mark) => mark.book === book);

/** Whether a drawing of this book ended without a word, rather than going on in another window. */
export function wasLeftUnfinished(book: string) {
  owner ??= readOwner();
  return readLocalStorageValue(KEY, [], Marks).some(
    (mark) =>
      mark.book === book && (mark.owner === owner || Math.abs(Date.now() - mark.at) >= FRESH_MS),
  );
}

export function setUnfinishedMark(book: string, unfinished: boolean) {
  if (!unfinished && !hasUnfinishedMark(book)) return;
  const by = (owner ??= readOwner());
  writeLocalStorageValue(
    KEY,
    (marks) => {
      const others = marks.filter((mark) => mark.book !== book);
      return unfinished
        ? [...others, { book, owner: by, at: Date.now() }].slice(-MAX_BOOKS)
        : others;
    },
    [],
    Marks,
  );
}
