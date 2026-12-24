import type * as FileSystem from "effect/FileSystem";

/** For callers that probe a child path themselves. A link may lead to a directory. */
export const directoryCandidateNames = (entries: ReadonlyArray<FileSystem.DirectoryEntry>) =>
  entries
    .filter(({ type }) => type === "Directory" || type === "SymbolicLink" || type === "Unknown")
    .map(({ name }) => name);
