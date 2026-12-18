import { EnvironmentId, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { orchestrationEnvironment } from "../state/orchestration";
import { openThreadGroupDialog, ThreadGroupDialogHost } from "./ThreadGroupDialog";

const sent = vi.hoisted(() => [] as Array<{ environmentId: string; group: ThreadGroup | null }>);
const failOnce = vi.hoisted(() => new Set<string>());
const listed = vi.hoisted(() => ({ groups: null as unknown }));

// The session's operate grant on every environment, so a test can revoke it mid-dialog.
vi.mock(import("../state/orchestration"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const operate = Atom.make(true);
  const { v2 } = original.orchestrationEnvironment;
  return {
    ...original,
    orchestrationEnvironment: {
      ...original.orchestrationEnvironment,
      v2: { ...v2, dispatchCommand: { ...v2.dispatchCommand, permissionAtom: () => operate } },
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

// The picker's groups, so a test can show another environment's group as it reconnects.
vi.mock(import("../state/threads"), async (importOriginal) => {
  const original = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  const groups = Atom.make<ThreadGroup[]>([]);
  listed.groups = groups;
  return {
    ...original,
    environmentThreadShells: {
      ...original.environmentThreadShells,
      listedThreadGroupsAtom: groups,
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
      input: { group: ThreadGroup | null };
    }) => {
      sent.push({ environmentId, group: input.group });
      if (failOnce.delete(environmentId)) {
        return AsyncResult.failure(Cause.fail(new Error("The environment did not answer.")));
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
  failOnce.add("box");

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

it("joins a same-name group that appears after every first write failed", async () => {
  const thread = (id: string, environment: string) =>
    makeThreadFixture({
      environmentId: EnvironmentId.make(environment),
      id: ThreadId.make(id),
      title: id,
    });
  failOnce.add("laptop");
  failOnce.add("box");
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
