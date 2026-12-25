import { useAtomValue } from "@effect/atom-react";
import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  searchableThreadGroups,
  threadGroupName,
  threadGroupSearch,
} from "@t3tools/client-runtime/state/thread-groups";
import { CommandId, type EnvironmentId, type ThreadGroup } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { create } from "zustand";

import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { m } from "../i18n/messages";
import { environmentPresentations } from "../state/presentation";
import { useAtomCommand } from "../state/use-atom-command";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironmentThreadGroupsEnabled, readThreadShells } from "../state/entities";
import { filterSidebarV2VisibleThreads } from "./Sidebar.logic";
import { orchestrationEnvironment } from "../state/orchestration";
import { environmentThreadShells, threadEnvironment, threadFamilies } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { textDirection } from "../textDirection";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { toastManager } from "./ui/toast";
import { ThreadGroupIcon } from "./ProjectFavicon";

// The full Lucide set loads only when a group is edited.
const GroupIconEditor = lazy(() => import("./ThreadGroupIconEditor"));

type Thread = EnvironmentThreadShell;
type Request =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <ThreadGroupDialog request={request} close={close} />
    </DialogWindow>
  );
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

const groupUndoKey = (thread: Thread) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

/** The changes that take each grouped thread out of its group. */
function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each unsettled group that does not hold all
 * of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */

export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return appAtomRegistry
    .get(environmentThreadShells.listedThreadGroupsAtom)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group. Returns the failed threads and their errors.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const messages = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]) => {
    for (const { thread } of changes) ThreadUndo.invalidate("group", groupUndoKey(thread));
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = changes.flatMap(({ thread }, index) => {
      const result = results[index];
      if (result?._tag !== "Failure") return [];
      const error = squashAtomCommandFailure(result);
      const conflict =
        error instanceof Error && error.message.startsWith("The thread group changed.");
      const message =
        thrownErrorMessage(error, messages) ?? gt("Check the connection and try again.");
      return [{ index, thread, conflict, message }];
    });
    if (failed.length > 0) {
      const conflict = failed.find((failure) => failure.conflict);
      const other = failed.find((failure) => !failure.conflict);
      toastManager.add({
        type: "error",
        title: gt("Some threads could not be updated"),
        description: [conflict?.message, other?.message].filter(Boolean).join(" "),
      });
    }
    return failed;
  };
}

/** Takes grouped threads out of their groups, and offers to put them back. */
export function useUngroupThreads() {
  const setGroups = useSetThreadGroups();
  return async (threads: readonly Thread[]) => {
    const changes = ungrouped(threads);
    const failed = new Set((await setGroups(changes)).map((failure) => failure.index));
    const removed = changes.filter((_, index) => !failed.has(index));
    const removedKeys = new Set(removed.map(({ thread }) => groupUndoKey(thread)));
    const readMember = (groupId: string) =>
      readThreadShells().find(
        (thread) => thread.group?.id === groupId && !removedKeys.has(groupUndoKey(thread)),
      );
    for (const { thread } of removed) {
      const { group } = thread;
      if (!group) continue;
      const hadMembers = readMember(group.id) !== undefined;
      showThreadUndoNotice({
        action: "Ungrouped",
        claim: ThreadUndo.begin("group", groupUndoKey(thread)),
        undo: async () => {
          // The group may have a new name by now, or have been ended by another client.
          const current = readMember(group.id)?.group;
          if (hadMembers && !current) {
            return AsyncResult.failure(
              Cause.fail(new Error(m(msg("The group no longer exists.")))),
            );
          }
          const [failure] = await setGroups([
            { thread: { ...thread, group: null }, group: current ?? group },
          ]);
          // `setGroups` already showed the error, and an interrupted undo shows none.
          return failure ? AsyncResult.failure(Cause.interrupt()) : AsyncResult.success(undefined);
        },
        failureTitle: m(msg("Failed to undo ungroup")),
      });
    }
  };
}

/** Connected machines that change a whole group themselves, members no client loads included. */
function readGroupUpdateEnvironments(): ReadonlySet<EnvironmentId> {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  return new Set(
    [...presentations].flatMap(([environmentId, { connection, serverConfig }]) =>
      connection.phase === "connected" &&
      serverConfig?.environment.capabilities.threadGroupUpdate === true &&
      serverConfig.settings.threadGroupsEnabled &&
      appAtomRegistry.get(orchestrationEnvironment.updateThreadGroup.permissionAtom(environmentId))
        ? [environmentId]
        : [],
    ),
  );
}

/**
 * Renames or ends a group on every machine. One that cannot change the whole group itself, such
 * as an older server, gets a change for each member this client has loaded.
 */
function useUpdateThreadGroup() {
  const gt = useGT();
  const messages = useMessages();
  const setGroups = useSetThreadGroups();
  const updateGroup = useAtomCommand(orchestrationEnvironment.updateThreadGroup, {
    reportFailure: false,
  });
  return async (groupId: string, group: ThreadGroup | null, loaded: readonly Thread[]) => {
    const whole = readGroupUpdateEnvironments();
    const [results, failed] = await Promise.all([
      Promise.all(
        [...whole].map((environmentId) =>
          updateGroup({
            environmentId,
            input: { commandId: CommandId.make(randomUUID()), groupId, group },
          }),
        ),
      ),
      setGroups(
        loaded
          .filter((thread) => !whole.has(thread.environmentId))
          .map((thread) => ({ thread, group })),
      ),
    ]);
    const failure = results.find((result) => result._tag === "Failure");
    if (failure?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt("Some threads could not be updated"),
        description:
          thrownErrorMessage(squashAtomCommandFailure(failure), messages) ??
          gt("Check the connection and try again."),
      });
    }
    return failure === undefined && failed.length === 0;
  };
}

const searchableGroupsAtom = Atom.make((get) =>
  searchableThreadGroups(get(environmentThreadShells.listedThreadGroupsAtom)),
);
const EMPTY_SEARCHABLE_GROUPS_ATOM = Atom.make<Atom.Type<typeof searchableGroupsAtom>>([]);
const ZERO_MEMBER_COUNT_ATOM = Atom.make(0);
const NO_THREAD_SHELLS_ATOM = Atom.make<ReadonlyArray<Thread>>(Object.freeze([]));

const visibleThreadsAtom = Atom.make((get) =>
  filterSidebarV2VisibleThreads(
    get(environmentThreadShells.threadShellsAtom),
    null,
    get(environmentThreadShells.delegatedUnderParentAtom),
  ),
);

const visibleGroupMemberCountAtom = Atom.family((groupId: string) =>
  Atom.make(
    (get) => get(visibleThreadsAtom).filter((thread) => thread.group?.id === groupId).length,
  ),
);

const GROUP_SET_PAYLOAD = { type: "thread.group.set" };
// Keyed by the target environments, newline-joined; access can be revoked while the dialog is open.
const groupWritePermittedAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    environmentIds
      .split("\n")
      .filter(Boolean)
      .every((environmentId) =>
        get(
          orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
            environmentId as EnvironmentId,
            GROUP_SET_PAYLOAD,
          ),
        ),
      ),
  ),
);

// The server's row. The shown one already has the group a save in flight asks for.
function serverThread(get: <A>(atom: Atom.Atom<A>) => A, { environmentId, id }: Thread) {
  return get(threadFamilies.snapshotAtom(environmentId))?.threads.find((t) => t.id === id);
}

type PendingThread = { thread: Thread; conflict: boolean };

// The conflict can arrive before the shell update. Capture only the first move so a later
// change while the dialog is open still fails the next membership check.
const pendingThreadsAtom = Atom.family((failed: readonly PendingThread[]) =>
  Atom.make((get) => {
    const previous = Option.getOrElse(get.self<readonly PendingThread[]>(), () => failed);
    return previous.map((entry) => {
      if (!entry.conflict) return entry;
      const { thread } = entry;
      const current = serverThread(get, thread);
      // A missing row is not a move. It returns when the thread leaves the archive.
      if (
        !current ||
        (current.group?.id === thread.group?.id && current.group?.name === thread.group?.name)
      ) {
        return entry;
      }
      return { thread: { ...thread, group: current.group }, conflict: false };
    });
  }),
);

function ThreadGroupDialog({ request, close }: { request: Request; close: () => void }) {
  const gt = useGT();
  const listedGroups = useAtomValue(
    request.kind === "add" ? searchableGroupsAtom : EMPTY_SEARCHABLE_GROUPS_ATOM,
  );
  const memberCount = useAtomValue(
    request.kind === "rename"
      ? visibleGroupMemberCountAtom(request.group.id)
      : ZERO_MEMBER_COUNT_ATOM,
  );
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  // The heading may miss the icon when a filter hides the member that holds it.
  const [icon, setIcon] = useState<ThreadGroup["icon"] | null>(() =>
    request.kind === "rename"
      ? (request.group.icon ??
        readThreadShells().find(
          (thread) => thread.group?.id === request.group.id && thread.group.icon,
        )?.group?.icon)
      : undefined,
  );
  const [busy, setBusy] = useState(false);
  // A new group is in the list before the reply, but the dialog that makes it must not offer it.
  const [groups, setOfferedGroups] = useState(listedGroups);
  if (!busy && groups !== listedGroups) setOfferedGroups(listedGroups);
  // After a partial failure, retry only the threads that did not move: the moved ones no longer
  // match their snapshot group, so resending them would fail the server's membership check.
  const [failedThreads, setFailedThreads] = useState<readonly PendingThread[]>([]);
  const pending = useAtomValue(pendingThreadsAtom(failedThreads));
  const pendingThreads =
    pending.length > 0 ? pending.map((entry) => entry.thread) : request.threads;
  // A new group that some threads already joined keeps its id on retry, even before the picker
  // lists it or lists another group of that name, so the retry cannot split it into two groups.
  const [startedGroup, setStartedGroup] = useState<ThreadGroup | null>(null);
  const setGroups = useSetThreadGroups();
  const updateGroup = useUpdateThreadGroup();
  const shells = useAtomValue(
    request.kind === "add" ? NO_THREAD_SHELLS_ATOM : environmentThreadShells.threadShellsAtom,
  );
  // A rename or ungroup covers every member, including threads a filter or the archive hides.
  const targets =
    request.kind === "add"
      ? pendingThreads
      : shells.filter((thread) => thread.group?.id === request.group.id);
  const permitted = useAtomValue(
    groupWritePermittedAtom(
      [...new Set(targets.map((thread) => thread.environmentId))].toSorted().join("\n"),
    ),
  );
  const locked = busy || !permitted;
  const removing = request.kind === "dissolve";
  const groupName = threadGroupName(name);
  // Match only offered groups so typing a name cannot silently reopen a settled group.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.lowercaseName === groupName?.toLowerCase())?.group
      : undefined;
  const matchesSearch = threadGroupSearch(groupName ?? "");

  const apply = async (target: ThreadGroup | null) => {
    setBusy(true);
    if (request.kind !== "add") {
      if (await updateGroup(request.group.id, target, targets)) close();
      else setBusy(false);
      return;
    }
    // A thread may move away and back while another server is still saving.
    const attempt = pendingThreadsAtom(targets.map((thread) => ({ thread, conflict: true })));
    const release = appAtomRegistry.mount(attempt);
    const failed = await setGroups(targets.map((thread) => ({ thread, group: target })));
    const duringSave = appAtomRegistry.get(attempt);
    release();
    if (failed.length === 0) {
      close();
      return;
    }
    setFailedThreads(
      failed.map((failure) => {
        const firstMove = duringSave[failure.index];
        if (!failure.conflict || !firstMove || firstMove.conflict) return failure;
        const { thread } = failure;
        const current = serverThread((atom) => appAtomRegistry.get(atom), thread);
        // Only a return to the submitted membership supersedes the first move.
        return current &&
          current.group?.id === thread.group?.id &&
          current.group?.name === thread.group?.name
          ? { thread, conflict: false }
          : firstMove;
      }),
    );
    // Only a group some thread joined exists; a later failure keeps the first one recorded.
    if (target !== null && startedGroup === null && failed.length < targets.length) {
      setStartedGroup(target);
    }
    setBusy(false);
  };

  const title =
    request.kind === "rename"
      ? gt("Edit group")
      : removing
        ? gt("Ungroup threads")
        : gt("Add to group");
  const submit = () => {
    if (locked) return;
    if (removing) return void apply(null);
    if (groupName === null || icon === null) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: groupName, ...(icon ? { icon } : {}) }
        : startedGroup?.name.toLowerCase() === groupName.toLowerCase()
          ? startedGroup
          : (namedGroup ?? { id: randomUUID(), name: groupName }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className={request.kind === "rename" ? "sm:w-[34rem]" : "sm:max-w-md"}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : request.kind === "rename" ? (
              <DialogDescription>
                <T>Change the group's name, icon, and color.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {request.kind === "rename" ? (
              <Suspense fallback={<div className="h-[34rem]" />}>
                <GroupIconEditor
                  name={name}
                  onNameChange={setName}
                  fallbackName={request.group.name}
                  icon={icon}
                  onIconChange={setIcon}
                  count={memberCount}
                />
              </Suspense>
            ) : removing ? null : (
              <Input
                aria-label={gt("Group name")}
                dir="auto"
                autoFocus
                placeholder={gt("Group name")}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      pendingThreads.some((t) => t.group?.id !== g.group.id) && matchesSearch(g),
                  )
                  .map(({ group: g }) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={locked}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      <ThreadGroupIcon
                        icon={g.icon}
                        className="size-4 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate" dir={textDirection(g.name)}>
                        {g.name}
                      </span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button
              type="submit"
              disabled={locked || (!removing && (groupName === null || icon === null))}
            >
              {removing
                ? title
                : request.kind === "rename"
                  ? gt("Save")
                  : namedGroup
                    ? gt("Add to group")
                    : gt("Create group")}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
