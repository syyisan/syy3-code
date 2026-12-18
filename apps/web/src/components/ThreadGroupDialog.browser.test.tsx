import { EnvironmentId, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { openThreadGroupDialog, ThreadGroupDialogHost } from "./ThreadGroupDialog";

const sent = vi.hoisted(() => [] as Array<{ environmentId: string; group: ThreadGroup | null }>);
const failOnce = vi.hoisted(() => new Set<string>());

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
  await userEvent.type(input, "{Enter}");
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2]?.environmentId).toBe("box");
  expect(sent[2]?.group?.id).toBe(sent[0]?.group?.id);
  await expect.element(dialog).not.toBeInTheDocument();
});
