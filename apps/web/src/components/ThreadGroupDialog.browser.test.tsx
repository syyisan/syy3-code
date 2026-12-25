import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { orchestrationEnvironment } from "../state/orchestration";
import { useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import {
  openThreadGroupDialog,
  ThreadGroupDialogHost,
  useUngroupThreads,
} from "./ThreadGroupDialog";

const sent = vi.hoisted(
  () =>
    [] as Array<{
      environmentId: string;
      group: ThreadGroup | null;
      expectedGroup?: ThreadGroup | null;
    }>,
);
const groupUpdates = vi.hoisted(
  () => [] as Array<{ environmentId: string; groupId: string; group: ThreadGroup | null }>,
);
const failOnce = vi.hoisted(() => new Map<string, string>());
const listed = vi.hoisted(() => ({
  groups: null as unknown,
  shells: null as unknown,
  server: null as unknown,
  presentations: null as unknown,
}));

vi.mock(import("../state/presentation"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const presentations = Atom.make(new Map()).pipe(Atom.keepAlive);
  listed.presentations = presentations;
  return {
    ...original,
    environmentPresentations: {
      ...original.environmentPresentations,
      presentationsAtom: presentations,
    },
  };
});

// Records whole-group changes; every other command keeps its real runner.
vi.mock(import("../state/use-atom-command"), async (importOriginal) => {
  const original = await importOriginal();
  const { orchestrationEnvironment } = await import("../state/orchestration");
  return {
    ...original,
    useAtomCommand: ((command: never, options: never) => {
      const run = original.useAtomCommand(command, options);
      if (command !== (orchestrationEnvironment.updateThreadGroup as unknown)) return run;
      return async ({
        environmentId,
        input,
      }: {
        environmentId: string;
        input: { groupId: string; group: ThreadGroup | null };
      }) => {
        groupUpdates.push({ environmentId, groupId: input.groupId, group: input.group });
        const failure = failOnce.get(environmentId);
        if (failure === undefined) return AsyncResult.success({ updatedCount: 1 });
        failOnce.delete(environmentId);
        return AsyncResult.failure(Cause.fail(new Error(failure)));
      };
    }) as never,
  };
});

// The session's operate grant, so a test can revoke it mid-dialog; "read-only" never has it.
vi.mock(import("../state/orchestration"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const operate = Atom.make(true);
  const readOnly = Atom.make(false);
  const { v2 } = original.orchestrationEnvironment;
  return {
    ...original,
    orchestrationEnvironment: {
      ...original.orchestrationEnvironment,
      updateThreadGroup: {
        ...original.orchestrationEnvironment.updateThreadGroup,
        permissionAtom: (environmentId: string | null) =>
          environmentId === "read-only" ? readOnly : operate,
      },
      v2: {
        ...v2,
        dispatchCommand: {
          ...v2.dispatchCommand,
          permissionAtom: (environmentId: string | null) =>
            environmentId === "read-only" ? readOnly : operate,
        },
      },
    },
  };
});
const setOperate = (allowed: boolean) =>
  appAtomRegistry.set(
    orchestrationEnvironment.v2.dispatchCommand.permissionAtom(
      EnvironmentId.make("laptop"),
    ) as Atom.Writable<boolean>,
    allowed,
  );

// The picker's groups and the loaded threads, so a test can change them while the dialog is open.
vi.mock(import("../state/threads"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const groups = Atom.make<ThreadGroup[]>([]);
  listed.groups = groups;
  const shells = Atom.make<EnvironmentThreadShell[]>([]).pipe(Atom.keepAlive);
  listed.shells = shells;
  const server = Atom.make<{ threads: EnvironmentThreadShell[] } | null>(null);
  listed.server = server;
  return {
    ...original,
    threadFamilies: { ...original.threadFamilies, snapshotAtom: () => server as never },
    environmentThreadShells: {
      ...original.environmentThreadShells,
      listedThreadGroupsAtom: groups,
      threadShellsAtom: shells,
    },
  };
});

vi.mock(import("../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: { group: ThreadGroup | null; expectedGroup?: ThreadGroup | null };
    }) => {
      sent.push({ environmentId, ...input });
      const failure = failOnce.get(environmentId);
      if (failure !== undefined) {
        failOnce.delete(environmentId);
        return AsyncResult.failure(Cause.fail(new Error(failure)));
      }
      return AsyncResult.success(undefined);
    }) as never,
}));

it("retries a partly created group under the same id", async () => {
  const thread = (id: string, environment: string) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make(environment),
      id: ThreadId.make(id),
      title: id,
    });
  failOnce.set("box", "The environment did not answer.");

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({
    kind: "add",
    threads: [thread("on-laptop", "laptop"), thread("on-box", "box")],
  });

  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: "Group name" });
  await userEvent.fill(input, "Release");
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(2);

  // Only the failed thread is retried, and it joins the group the other thread already joined.
  await expect.element(dialog.getByRole("button", { name: "Create group" })).toBeEnabled();
  // A reconnecting environment offers an unrelated group of the same name meanwhile.
  appAtomRegistry.set(listed.groups as Atom.Writable<ThreadGroup[]>, [
    { id: "elsewhere", name: "release" },
  ]);
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]?.environmentId).toBe("box");
  expect(sent[2]?.group?.id).toBe(sent[0]?.group?.id);
  await expect.element(dialog).not.toBeInTheDocument();
});

it("retries a thread another client moved from the group it is in now", async () => {
  const before = sent.length;
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("laptop"),
    id: ThreadId.make("moved-elsewhere"),
    title: "moved-elsewhere",
  });
  const moved = { id: "moved", name: "Moved" };
  failOnce.set("laptop", "The thread group changed. Review its membership and try again.");

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({ kind: "add", threads: [thread] });

  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: "Group name" });
  await userEvent.fill(input, "Target");
  await userEvent.type(input, "{Enter}");
  await expect.element(dialog.getByRole("button", { name: "Create group" })).toBeEnabled();
  // The refusal can arrive before the list shows the move.
  appAtomRegistry.set(
    listed.server as Atom.Writable<{ threads: EnvironmentThreadShell[] } | null>,
    { threads: [{ ...thread, group: moved }] },
  );
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(before + 2);
  expect(sent.slice(before).map((change) => change.expectedGroup)).toEqual([null, moved]);
  await expect.element(dialog).not.toBeInTheDocument();
});

it("saves a group name pasted with a tab", async () => {
  const before = sent.length;

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({
    kind: "add",
    threads: [
      makeThreadFixture({
        environmentId: EnvironmentId.make("laptop"),
        id: ThreadId.make("tab-name"),
        title: "tab-name",
      }),
    ],
  });

  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: "Group name" });
  await userEvent.fill(input, "Release\tTrain");
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(before + 1);
  expect(sent.at(-1)?.group?.name).toBe("Release Train");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("joins a same-name group that appears after every first write failed", async () => {
  const thread = (id: string, environment: string) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make(environment),
      id: ThreadId.make(id),
      title: id,
    });
  failOnce.set("laptop", "The environment did not answer.");
  failOnce.set("box", "The environment did not answer.");
  const before = sent.length;

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({
    kind: "add",
    threads: [thread("first-laptop", "laptop"), thread("first-box", "box")],
  });

  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: "Group name" });
  await userEvent.fill(input, "Release");
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(before + 2);

  // No thread joined the new group, so the retry joins the existing one instead of a duplicate.
  await expect.element(dialog.getByRole("button", { name: "Create group" })).toBeEnabled();
  appAtomRegistry.set(listed.groups as Atom.Writable<ThreadGroup[]>, [
    { id: "existing-release", name: "Release" },
  ]);
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(before + 4);
  expect(sent.slice(before + 2).map((change) => change.group?.id)).toEqual([
    "existing-release",
    "existing-release",
  ]);
  await expect.element(dialog).not.toBeInTheDocument();
});

it("locks group changes once operate access is revoked while the dialog is open", async () => {
  const before = sent.length;
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({
    kind: "add",
    threads: [
      makeThreadFixture({
        environmentId: EnvironmentId.make("laptop"),
        id: ThreadId.make("revoked"),
        title: "revoked",
      }),
    ],
  });
  const dialog = page.getByRole("dialog");
  const input = dialog.getByRole("textbox", { name: "Group name" });
  appAtomRegistry.set(listed.groups as Atom.Writable<ThreadGroup[]>, [
    { id: "existing", name: "Existing" },
  ]);
  await userEvent.fill(input, "Release");
  await expect.element(dialog.getByRole("button", { name: "Create group" })).toBeEnabled();

  setOperate(false);
  await expect.element(dialog.getByRole("button", { name: "Create group" })).toBeDisabled();
  await userEvent.fill(input, "");
  await expect.element(dialog.getByRole("button", { name: "Existing" })).toBeDisabled();
  await userEvent.fill(input, "Release");
  await userEvent.type(input, "{Enter}");
  expect(sent.length).toBe(before);
  await expect.element(dialog).toBeInTheDocument();
  setOperate(true);
});

it("locks an ungroup that would reach an archived member on a read-only machine", async () => {
  const release = { id: "release", name: "Release" };
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({ kind: "dissolve", threads: [], group: release });
  const ungroup = page.getByRole("dialog").getByRole("button", { name: "Ungroup threads" });
  await expect.element(ungroup).toBeEnabled();
  appAtomRegistry.set(listed.shells as Atom.Writable<EnvironmentThreadShell[]>, [
    makeThreadFixture({
      environmentId: EnvironmentId.make("read-only"),
      id: ThreadId.make("archived-member"),
      title: "archived-member",
      group: release,
      archivedAt: "2026-12-01T00:00:00.000Z",
    }),
  ]);
  await expect.element(ungroup).toBeDisabled();
});

it("ends a group on every machine, loaded members or not", async () => {
  const release = { id: "ended", name: "Release" };
  const machine = (threadGroupUpdate: boolean, phase = "connected") => ({
    connection: { phase },
    serverConfig: {
      environment: { capabilities: { threadGroupUpdate } },
      settings: { threadGroupsEnabled: true },
    },
  });
  appAtomRegistry.set(
    listed.presentations as Atom.Writable<ReadonlyMap<string, unknown>>,
    new Map([
      ["laptop", machine(true)],
      ["older", machine(false)],
      ["read-only", machine(true)],
      ["away", machine(true, "offline")],
    ]),
  );
  const member = (id: string, environment: string) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make(environment),
      id: ThreadId.make(id),
      title: id,
      group: release,
    });
  appAtomRegistry.set(listed.shells as Atom.Writable<EnvironmentThreadShell[]>, [
    member("on-older", "older"),
  ]);
  const before = sent.length;
  failOnce.set("laptop", "The environment did not answer.");

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({ kind: "dissolve", threads: [], group: release });
  const dialog = page.getByRole("dialog");
  const ungroup = dialog.getByRole("button", { name: "Ungroup threads" });
  // Without the app's styles the backdrop covers the dialog, so a click cannot land.
  const pressUngroup = async () => {
    await expect.element(ungroup).toBeEnabled();
    (ungroup.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
  };
  await pressUngroup();

  // The machine with no loaded member is asked too, and its failure keeps the dialog open.
  const change = { environmentId: "laptop", groupId: "ended", group: null };
  await expect.poll(() => groupUpdates).toEqual([change]);
  expect(sent.slice(before).map((entry) => entry.environmentId)).toEqual(["older"]);
  await expect.element(ungroup).toBeEnabled();

  await pressUngroup();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(groupUpdates).toEqual([change, change]);
});

it.each([
  { name: "back in its renamed group", others: true, now: "renamed", group: "Shipped" },
  {
    name: "back in the group it was the last member of",
    others: false,
    now: "gone",
    group: "Release",
  },
  { name: "nowhere once the group was ended elsewhere", others: true, now: "gone", group: null },
])("undoing an ungroup puts the thread $name", async ({ others, now, group }) => {
  const kept = { id: "kept", name: "Release" };
  const shell = (id: string, threadGroup: ThreadGroup | null) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make("laptop"),
      id: ThreadId.make(id),
      title: id,
      group: threadGroup,
    });
  const setShells = (shells: EnvironmentThreadShell[]) =>
    appAtomRegistry.set(listed.shells as Atom.Writable<EnvironmentThreadShell[]>, shells);
  const thread = shell("ungrouped", kept);
  setShells(others ? [thread, shell("other-member", kept)] : [thread]);
  const before = sent.length;
  function Ungroup() {
    const ungroupThreads = useUngroupThreads();
    return <button onClick={() => void ungroupThreads([thread])}>Ungroup</button>;
  }
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Ungroup />
    </AppAtomRegistryProvider>,
  );
  await userEvent.click(page.getByRole("button", { name: "Ungroup" }));
  await expect.poll(() => useThreadUndoNotice.getState().notice?.action).toBe("Ungrouped");

  const left = shell("ungrouped", null);
  const renamed = { ...kept, name: "Shipped" };
  setShells(others ? [left, shell("other-member", now === "renamed" ? renamed : null)] : [left]);
  await useThreadUndoNotice.getState().notice?.undo();
  expect(sent.slice(before + 1).map((change) => change.group?.name)).toEqual(
    group === null ? [] : [group],
  );
});
