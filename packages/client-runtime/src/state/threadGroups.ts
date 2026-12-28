import type { ThreadGroup } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };
type Nestable = Pick<EnvironmentThreadShell, "environmentId" | "id" | "launchedFrom">;

/** Deeper launches list at this depth, so titles stay readable in a narrow sidebar. */
const MAX_NEST_DEPTH = 2;

export interface NestedMember<T> {
  readonly thread: T;
  readonly depth: number;
  /** Bit `n` is set when a later row continues the connector line at depth `n` past this row. */
  readonly rails: number;
}

/**
 * Lists each thread that another member launched below that member. Siblings keep their order, and
 * a thread whose launcher is not among `members` stays at the top level. Nesting a nested list
 * again changes nothing.
 */
export function nestLaunchedThreads<T extends Nestable>(
  members: readonly T[],
): readonly NestedMember<T>[] {
  const keyOf = (ref: { readonly environmentId: string; readonly id: string }) =>
    `${ref.environmentId}:${ref.id}`;
  const byKey = new Map<string, T>();
  if (members.some((thread) => thread.launchedFrom))
    for (const thread of members) byKey.set(keyOf(thread), thread);
  const launchers = new Map<T, T>();
  // In reverse, so a cycle breaks at its first member and that member stays first.
  for (const thread of [...members].reverse()) {
    const from = thread.launchedFrom;
    const launcher = from && byKey.get(`${from.environmentId}:${from.threadId}`);
    if (!launcher) continue;
    let ancestor: T | undefined = launcher;
    while (ancestor && ancestor !== thread) ancestor = launchers.get(ancestor);
    if (ancestor === undefined) launchers.set(thread, launcher);
  }
  const launched = new Map<T | undefined, T[]>();
  for (const thread of members) {
    const siblings = launched.get(launchers.get(thread));
    if (siblings) siblings.push(thread);
    else launched.set(launchers.get(thread), [thread]);
  }
  const rows: Array<{ thread: T; depth: number; rails: number }> = [];
  // A stack, since a chain of launches has no length limit.
  const pending = (launched.get(undefined) ?? []).map((thread) => ({ thread, depth: 0 })).reverse();
  for (let next = pending.pop(); next; next = pending.pop()) {
    rows.push({ ...next, rails: 0 });
    const depth = Math.min(next.depth + 1, MAX_NEST_DEPTH);
    for (const thread of [...(launched.get(next.thread) ?? [])].reverse())
      pending.push({ thread, depth });
  }
  let below = 0;
  for (const row of [...rows].reverse()) {
    row.rails = below & ((2 << row.depth) - 1);
    below = row.rails | (1 << row.depth);
  }
  return rows;
}

export function threadGroups<T extends Grouped>(threads: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  return groups;
}

// Each block takes its highest member's position in the shelf order, and lists launched threads
// below their launchers. With `groupsFirst`, the blocks keep that order but list before every ungrouped thread. Pinned keeps the order of its
// pins, and Settled the order it pages in, so neither asks for it.
export function adjacentGroupMembers<T extends Grouped & Nestable>(
  threads: readonly T[],
  groupsFirst = false,
): readonly T[] {
  const groups = threadGroups(threads);
  if (groups.size === 0) return threads;
  for (const [id, members] of groups)
    groups.set(
      id,
      nestLaunchedThreads(members).map((row) => row.thread),
    );
  if (groupsFirst)
    return [...groups.values()].flat().concat(threads.filter((thread) => !thread.group));
  const result: T[] = [];
  for (const thread of threads) {
    if (!thread.group) result.push(thread);
    else {
      const members = groups.get(thread.group.id);
      if (members) result.push(...members);
      groups.delete(thread.group.id);
    }
  }
  return result;
}

// A pinned member keeps the whole group in Pinned. Snoozed and settled members are not passed in:
// those decisions stay per thread.
export function placePinnedGroups<T extends Grouped>(pinned: T[], active: T[]) {
  const pinnedGroups = new Set<string>();
  for (const thread of pinned) if (thread.group) pinnedGroups.add(thread.group.id);
  if (pinnedGroups.size === 0) return;
  const stay: T[] = [];
  for (const thread of active.splice(0)) {
    (thread.group && pinnedGroups.has(thread.group.id) ? pinned : stay).push(thread);
  }
  active.push(...stay);
}

type GroupMember = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "modelSelection"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
>;

function pullRequestIdentity(thread: GroupMember) {
  // Every shown link counts: a row with a second pull request shows a badge its sibling does not.
  if (thread.pullRequests && resolveThreadCurrentPullRequestLink(thread.pullRequests)) {
    return visibleThreadPullRequests(thread.pullRequests)
      .map(threadPullRequestKeyOf)
      .sort()
      .join("\n");
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  return legacy ? threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)) : null;
}

/** The traits that differ between the members of a group. Rows show only these. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  /** Two or more traits differ, so they take a line under the title. */
  readonly multiline: boolean;
}

// One shared object for each combination, so a row re-renders only when its traits change.
// This fork has no sidebar row layouts, so a grouped row shows the differing traits itself.
const DIFFERENCES: readonly GroupDifferences[] = Array.from({ length: 16 }, (_, mask) => {
  const [environment, model, pullRequest, project] = [1, 2, 4, 8].map((bit) => (mask & bit) !== 0);
  return {
    environment: environment!,
    model: model!,
    pullRequest: pullRequest!,
    project: project!,
    multiline: Number(environment) + Number(model) + Number(pullRequest) > 1,
  };
});

export function groupDifferences<T extends GroupMember>(
  members: readonly T[],
  projectKey: (thread: T) => string,
): GroupDifferences {
  const first = members[0]!;
  const pullRequest = pullRequestIdentity(first);
  const differs = (same: (thread: T) => boolean) => members.some((thread) => !same(thread));
  return DIFFERENCES[
    (differs((t) => t.environmentId === first.environmentId) ? 1 : 0) |
      (differs(
        (t) =>
          t.modelSelection.model === first.modelSelection.model &&
          t.modelSelection.instanceId === first.modelSelection.instanceId,
      )
        ? 2
        : 0) |
      (differs((t) => pullRequestIdentity(t) === pullRequest) ? 4 : 0) |
      (differs((t) => projectKey(t) === projectKey(first)) ? 8 : 0)
  ]!;
}

type Listed = Grouped & Pick<EnvironmentThreadShell, "archivedAt" | "settledOverride">;

/**
 * The groups a thread can join: one per id among the unarchived `threads`, by name. A group
 * whose members have all settled is left out; reopen it to add threads again.
 */
export function listedThreadGroups(threads: readonly Listed[]): ThreadGroup[] {
  // A member that joined from an older client may lack the icon.
  return [...threadGroups(threads.filter((thread) => thread.archivedAt === null)).values()]
    .filter((members) => members.some((thread) => thread.settledOverride !== "settled"))
    .map((members) => (members.find((thread) => thread.group?.icon) ?? members[0]!).group!)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function threadGroupPullRequestCount(members: readonly GroupMember[]) {
  // A fork keeps its source's pull requests, so count each one once.
  const keys = new Set<string>();
  for (const thread of members) {
    const visible = visibleThreadPullRequests(thread.pullRequests);
    for (const link of visible) keys.add(threadPullRequestKeyOf(link));
    const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
    if (visible.length === 0 && legacy) {
      keys.add(threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)));
    }
  }
  return keys.size;
}

/**
 * `listedThreadGroups` that returns the previous array while the groups and their names stay
 * the same, so list rows that take it re-render only when a group changes.
 */
export function createListedThreadGroupsCache() {
  let previous: ThreadGroup[] = [];
  let previousKey = "";
  return (threads: readonly Listed[]) => {
    const groups = listedThreadGroups(threads);
    const key = groups
      .map((group) => `${group.id}\u0000${group.name}\u0000${JSON.stringify(group.icon ?? null)}`)
      .join("\n");
    if (key !== previousKey) {
      previous = groups;
      previousKey = key;
    }
    return previous;
  };
}

/** A typed group name the contract accepts, or null when nothing is left. */
export function threadGroupName(raw: string) {
  const name = raw
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 80)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return name.length > 0 ? name : null;
}

/** Groups with their names prepared for `threadGroupSearch`, so typing does not fold them again. */
export function searchableThreadGroups(groups: readonly ThreadGroup[]) {
  return groups.map((group) => {
    const lowercaseName = group.name.toLowerCase();
    const foldedName = foldSearchText(group.name);
    // Null when folding changes nothing, so most names need only one search.
    return { group, lowercaseName, foldedName: foldedName === lowercaseName ? null : foldedName };
  });
}

/** Whether a group's name contains `query`, as typed or without Latin accents, ignoring case. */
export function threadGroupSearch(query: string) {
  const lowercaseQuery = query.toLowerCase();
  const foldedQuery = foldSearchText(query);
  return ({
    lowercaseName,
    foldedName,
  }: ReturnType<typeof searchableThreadGroups>[number]): boolean =>
    foldedName === null
      ? lowercaseName.includes(foldedQuery)
      : // Folding composes か + U+3099 into が, which alone would hide it from か.
        lowercaseName.includes(lowercaseQuery) || foldedName.includes(foldedQuery);
}
