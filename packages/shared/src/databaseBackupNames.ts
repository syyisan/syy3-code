// @effect-diagnostics nodeBuiltinImport:off - Desktop calls this before the Effect runtime starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Desktop moves a database it cannot use to `<name>.incompatible-<time>-<id>`. */
export const incompatibleBackupPrefix = (file: string) =>
  `${NodePath.basename(file)}.incompatible-`;

/** How many names the file has; more than one means another name can write to it unseen. */
export const databaseNameCount = (file: string) =>
  NodeFS.statSync(file, { bigint: true, throwIfNoEntry: false })?.nlink;

/**
 * Finds a backup name that is still the same file as `file`. syy3code 1.2.0 linked the backup
 * before it removed the original name, so an interrupted move left both. SQLite finds a write-ahead
 * log by name: using the file through both names can corrupt it. Throws when it cannot tell.
 */
export function findLinkedIncompatibleBackup(file: string): string | undefined {
  const info = NodeFS.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile() || info.nlink === 1n) return undefined;
  const directory = NodePath.dirname(file);
  const prefix = incompatibleBackupPrefix(file);
  return NodeFS.readdirSync(directory)
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => NodePath.join(directory, entry))
    .find((entry) => {
      const other = NodeFS.lstatSync(entry, { bigint: true, throwIfNoEntry: false });
      return other?.isFile() === true && other.dev === info.dev && other.ino === info.ino;
    });
}
