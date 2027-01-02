import { trimAsciiWhitespace, type VcsRef } from "@t3tools/contracts";

/** An empty base is automatic: the project's default branch, else `main`, `master` or the only branch. */
export function scheduledTaskWorktreeBaseRef(
  baseRef: string,
  refs: ReadonlyArray<Pick<VcsRef, "name" | "isDefault">>,
): string {
  const picked = trimAsciiWhitespace(baseRef);
  if (picked) return picked;
  const defaultRef = refs.find((ref) => ref.isDefault);
  if (defaultRef) return defaultRef.name;
  for (const name of ["main", "master"]) {
    const match = refs.find((ref) => ref.name === name || ref.name === `origin/${name}`);
    if (match) return match.name;
  }
  // Saving a missing "main" would make each run follow whichever branch is checked out then.
  return refs.length === 1 ? refs[0]!.name : "main";
}
