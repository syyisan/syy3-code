import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";

import {
  readEnvironmentShellLive,
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
} from "../state/entities";

/**
 * The group a group draft's first send starts its thread in, under the group's current name.
 * Undefined when the draft has no group, the machine it sends to has Thread groups off, or the
 * group was dissolved while the draft was open.
 */
export function draftSendGroup(
  group: ThreadGroup | undefined,
  environmentId: EnvironmentId,
): ThreadGroup | undefined {
  if (!group || !readEnvironmentThreadGroupsEnabled(environmentId)) return undefined;
  const copies = readThreadShells().flatMap((thread) =>
    thread.group?.id === group.id ? [thread.group] : [],
  );
  const current = copies.find((copy) => copy.icon) ?? copies[0];
  if (current) return current;
  // With the machine's threads live, no member means the group was dissolved; sending its id
  // would recreate it.
  return readEnvironmentShellLive(environmentId) ? undefined : group;
}
