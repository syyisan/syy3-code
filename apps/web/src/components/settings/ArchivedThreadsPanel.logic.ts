import {
  threadSearchSubject,
  type ThreadSearchShell,
} from "@t3tools/client-runtime/state/thread-search";
import { foldSearchQuery, scoreThreadSearch } from "@t3tools/shared/paletteSearch";

interface ArchivedSearchThread extends ThreadSearchShell {
  readonly project: { readonly title: string; readonly searchPath: string };
  readonly environmentLabel: string;
}

export function filterArchivedThreadGroups<
  Thread extends ArchivedSearchThread,
  Group extends { readonly title: string },
>(
  archivedGroups: ReadonlyArray<Group & { readonly threads: ReadonlyArray<Thread> }>,
  searchQuery: string,
  // A lone environment's name is hidden from the rows, so it must not match either.
  hasMultipleEnvironments = true,
) {
  const query = searchQuery.trim().toLocaleLowerCase();
  const foldedQuery = foldSearchQuery(searchQuery);
  const matches = (text: string) => text.toLocaleLowerCase().includes(query);
  const filtered = [];
  let firstRow = 0;
  for (const group of archivedGroups) {
    let threads = group.threads;
    if (query && !matches(group.title)) {
      // As in rankSearchItems, only try typos without a strong match. Keep archive order.
      for (const typos of [false, true]) {
        let strong = false;
        const matchedThreads: Thread[] = [];
        for (const thread of group.threads) {
          if (
            matches(thread.project.title) ||
            matches(thread.project.searchPath) ||
            (hasMultipleEnvironments && matches(thread.environmentLabel))
          ) {
            strong = true;
            matchedThreads.push(thread);
            continue;
          }
          if (!foldedQuery) continue;
          const match = scoreThreadSearch(
            foldedQuery,
            threadSearchSubject(
              thread,
              group.title,
              hasMultipleEnvironments ? thread.environmentLabel : undefined,
            ),
            0,
            { typos, picks: false },
          );
          if (match?.strong) strong = true;
          if (match) matchedThreads.push(thread);
        }
        threads = matchedThreads;
        if (strong || !foldedQuery) break;
      }
    }
    if (threads.length === 0) continue;
    filtered.push({ ...group, threads, firstRow });
    firstRow += threads.length;
  }
  return filtered;
}
