import { EnvironmentId, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, type Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { ProjectId } from "@t3tools/contracts";
import { openThreadGroupDialog, ThreadGroupDialogHost } from "./ThreadGroupDialog";

const sent = vi.hoisted(() => [] as Array<{ environmentId: string; group: ThreadGroup | null }>);
const failOnce = vi.hoisted(() => new Set<string>());
const listed = vi.hoisted(() => ({ groups: null as unknown }));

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

it("starts this client's open drafts for a dissolved group outside any group", async () => {
  const release = { id: "release", name: "Release" };
  const draftId = "dissolved-group-draft" as DraftId;
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      "laptop:project",
      scopeProjectRef(EnvironmentId.make("laptop"), ProjectId.make("project")),
      draftId,
      { group: release },
    );

  await using _screen = await render(
    <AppAtomRegistryProvider>
      <ThreadGroupDialogHost />
    </AppAtomRegistryProvider>,
  );
  openThreadGroupDialog({ kind: "dissolve", threads: [], group: release });
  const dialog = page.getByRole("dialog");
  const ungroup = dialog.getByRole("button", { name: "Ungroup threads" });
  await expect.element(ungroup).toBeEnabled();
  // The dialog's opening overlay can intercept pointer events; a DOM click submits the form.
  (ungroup.element() as HTMLButtonElement).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)?.group).toBeUndefined();
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).not.toBeNull();
});
