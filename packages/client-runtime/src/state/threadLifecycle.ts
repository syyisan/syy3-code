import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Atom } from "effect/reactivity";

import { toServerClock } from "../clock.ts";
import { isBranchPullRequestLinkedElsewhere } from "../threadPullRequests.ts";
import type { AtomCommand } from "./runtime.ts";
import {
  type EnvironmentShellState,
  type ShellCommandReceipt,
  sameShellEventLog,
  shellCommandHistoryInvalidated,
} from "./shell.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  sequence?: number;
}

const appliedRows = new WeakMap<
  object,
  { readonly source: OrchestrationV2ThreadShell; readonly row: OrchestrationV2ThreadShell }
>();

/**
 * `apply(source)`, or the row it gave last time for the same `update` and `source`, so a change
 * to one thread leaves the rows of the others waiting as they are. Held per update, not per row:
 * readers can briefly see different updates for one row.
 */
export function applyOnce(
  update: object,
  source: OrchestrationV2ThreadShell,
  apply: (source: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell,
): OrchestrationV2ThreadShell {
  const held = appliedRows.get(update);
  if (held?.source === source) return held.row;
  const row = apply(source);
  appliedRows.set(update, { source, row });
  return row;
}

type Threads = OrchestrationV2ShellSnapshot["threads"];
const releasedThreads = new WeakMap<Threads, Threads>();
const releasedRows = new WeakMap<Threads[number], Threads[number]>();

/** Drops each branch pull request that another thread on the same shared checkout linked. */
function withoutBranchPullRequestsLinkedElsewhere(snapshot: OrchestrationV2ShellSnapshot) {
  const source = snapshot.threads;
  let threads = releasedThreads.get(source);
  if (threads === undefined) {
    threads = source.map((thread) => {
      const branch = thread.branchPullRequest;
      if (!branch || !isBranchPullRequestLinkedElsewhere(source, thread, branch)) return thread;
      let row = releasedRows.get(thread);
      if (!row) releasedRows.set(thread, (row = { ...thread, branchPullRequest: null }));
      return row;
    });
    if (threads.every((thread, index) => thread === source[index])) threads = source;
    releasedThreads.set(source, threads);
  }
  return threads === source ? snapshot : { ...snapshot, threads };
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  /** Without it, an accepted update waits for its sequence even when the shell rewinds. */
  commandHistoryAtom?: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(pendingAtom(environmentId));
      if (snapshot === null) return snapshot;
      if (pending.length === 0) return withoutBranchPullRequestsLinkedElsewhere(snapshot);
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        if (update.sequence !== undefined && update.sequence <= snapshot.snapshotSequence) continue;
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) return withoutBranchPullRequestsLinkedElsewhere(snapshot);
      return withoutBranchPullRequestsLinkedElsewhere({
        ...snapshot,
        threads: snapshot.threads.map((thread) =>
          (byThread.get(thread.id) ?? []).reduce(
            (current, update) => applyOnce(update, current, update.apply),
            thread,
          ),
        ),
      });
    }),
  );

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(pendingAtom(environmentId)).map((update) => update.threadId)),
    ),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      ShellCommandReceipt,
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Input },
    ShellCommandReceipt["value"],
    E
  > {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          // The server stamps these fields and judges a wake time, so read its clock.
          const now = DateTime.makeUnsafe(
            toServerClock(target.environmentId, DateTime.toEpochMillis(DateTime.nowUnsafe())),
          );
          const pending = pendingAtom(target.environmentId);
          const source = sourceSnapshotAtom(target.environmentId);
          const history = commandHistoryAtom?.(target.environmentId);
          let latest = registry.get(source);
          const update: PendingThreadUpdate = {
            threadId: target.input.threadId,
            apply: (thread) => apply(thread, target.input, now, update.sequence !== undefined),
          };
          const remove = () =>
            registry.update(pending, (current) => current.filter((item) => item !== update));
          // Stays applied after the reply until a snapshot at or past its sequence replaces it,
          // or the shell rewinds (a restored backup) past the event log the reply refers to.
          const confirm = ({ value: { sequence }, dispatched }: ShellCommandReceipt) => {
            update.sequence = sequence;
            // `apply` shows an accepted update differently.
            appliedRows.delete(update);
            registry.update(pending, (current) => [...current]);
            const reconcile = () => {
              const snapshot = registry.get(source);
              const currentHistory = history && registry.get(history);
              if (
                shellCommandHistoryInvalidated(dispatched, currentHistory) ||
                snapshot === null ||
                snapshot.snapshotSequence >= sequence ||
                (history !== undefined &&
                  currentHistory === undefined &&
                  latest !== null &&
                  snapshot.snapshotSequence < latest.snapshotSequence &&
                  !sameShellEventLog(latest, snapshot))
              ) {
                remove();
                unsubscribeSource();
                unsubscribeHistory();
              } else {
                latest = snapshot;
              }
            };
            const unsubscribeSource = registry.subscribe(source, reconcile);
            const unsubscribeHistory = history ? registry.subscribe(history, reconcile) : () => {};
            reconcile();
          };
          registry.update(pending, (current) => [...current, update]);
          return command.run(registry, target).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => (Exit.isSuccess(exit) ? confirm(exit.value) : remove())),
            ),
            Effect.map(({ value }) => value),
          );
        }),
    };
  }

  return { snapshotAtom, pendingThreadIdsAtom, wrap };
}
