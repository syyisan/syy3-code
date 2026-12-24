import * as Schema from "effect/Schema";
import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";

/**
 * Books whose drawing began and never answered. The entry is written before the drawing starts, so
 * it is still there after a freeze or a crash that ended the app, and restored tabs can leave the
 * book closed instead of freezing at every start.
 */
const KEY = "t3code:epub-unfinished:v1";
const Books = Schema.Array(Schema.String);
const MAX_BOOKS = 50;

export const isUnfinished = (book: string) => readLocalStorageValue(KEY, [], Books).includes(book);

export function setUnfinished(book: string, unfinished: boolean) {
  if (!unfinished && !isUnfinished(book)) return;
  writeLocalStorageValue(
    KEY,
    (books) => {
      const others = books.filter((other) => other !== book);
      return unfinished ? [...others, book].slice(-MAX_BOOKS) : others;
    },
    [],
    Books,
  );
}
