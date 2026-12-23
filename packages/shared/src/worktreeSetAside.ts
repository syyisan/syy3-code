const BEFORE =
  "Reverting files recreated this thread's worktree. Files that could not be put back were kept in ";
const AFTER = ". Copy what you still need into the worktree, then delete that folder.";

/** The notice a file rewind leaves in the thread; clients read the folder back to translate it. */
export const worktreeSetAsideMessage = (folder: string): string => `${BEFORE}${folder}${AFTER}`;

export const worktreeSetAsideFolder = (message: string): string | null =>
  message.startsWith(BEFORE) && message.endsWith(AFTER)
    ? message.slice(BEFORE.length, -AFTER.length)
    : null;
