import { EnvironmentId, ProjectReadFileError, ProjectWriteFileError } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const { read, write } = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn() }));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/use-atom-query-runner"), () => ({
  useAtomQueryRunner: (() => read) as never,
}));
vi.mock(import("~/state/use-atom-command"), () => ({ useAtomCommand: (() => write) as never }));

import { render } from "../../../test/render";
import { toastManager } from "../ui/toast";
import { ProposedPlanCard } from "./ProposedPlanCard";

it("collapses a long plan whose lines end in bare carriage returns", async () => {
  const plan = ["# Plan", ...Array.from({ length: 21 }, (_, i) => `- Step ${i + 1}`)].join("\r");

  await using screen = await render(
    <ProposedPlanCard
      planMarkdown={plan}
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );

  await expect.element(screen.getByRole("button", { name: "Expand plan" })).toBeVisible();
  await expect.element(screen.getByText("Step 21")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Expand plan" }).click();
  await expect.element(screen.getByText("Step 21")).toBeVisible();
});

async function openSaveDialog(disk: { text: string | null }) {
  read.mockReset().mockImplementation(async () =>
    AsyncResult.success({
      relativePath: "plan.md",
      contents: disk.text ?? "",
      byteLength: 0,
      truncated: false,
      exists: disk.text !== null,
    }),
  );
  write.mockReset().mockImplementation(async ({ input }) => {
    if (input.ifRevisions && !input.ifRevisions.includes(fileContentRevision(disk.text ?? ""))) {
      const failure = "changed_on_disk";
      return AsyncResult.failure(
        Cause.fail(new ProjectWriteFileError({ cwd: "/", relativePath: "f", failure })),
      );
    }
    disk.text = input.contents;
    return AsyncResult.success({ relativePath: input.relativePath });
  });
  const screen = await render(
    <ProposedPlanCard
      planMarkdown="# The plan"
      environmentId={EnvironmentId.make("environment-local")}
      cwd="/workspace"
      workspaceRoot="/workspace"
    />,
  );
  await screen.getByRole("button", { name: "Plan actions" }).click();
  await page.getByRole("menuitem", { name: "Save to workspace" }).click();
  return screen;
}
const saveButton = page.getByRole("button", { name: "Save", exact: true });
const replaceButton = page.getByRole("button", { name: "Replace", exact: true });

it("saves a plan to a new path without asking", async () => {
  const disk = { text: null as string | null };
  await using _screen = await openSaveDialog(disk);
  await saveButton.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(disk.text).toContain("# The plan");
  expect(write.mock.calls[0]![0].input).not.toHaveProperty("ifRevisions");
});

it("replaces an existing file only after a yes, and only the text the reader was asked about", async () => {
  const disk = { text: "my notes" as string | null };
  await using _screen = await openSaveDialog(disk);
  await saveButton.click();
  await expect.element(replaceButton).toBeVisible();
  expect(write).not.toHaveBeenCalled();

  const path = page.getByRole("textbox", { name: "Workspace path" });
  await path.fill("other.md");
  await expect.element(saveButton).toBeVisible();
  await saveButton.click();
  await expect.element(replaceButton).toBeVisible();
  expect(write).not.toHaveBeenCalled();

  // Changed after the question: ask again. Changed between the read and the write: refused.
  disk.text = "my newer notes";
  await replaceButton.click();
  await expect.element(replaceButton).toBeEnabled();
  expect(write).not.toHaveBeenCalled();
  read.mockImplementationOnce(async () => {
    const contents = disk.text;
    disk.text = "my newest notes";
    return AsyncResult.success({ contents, truncated: false, exists: true });
  });
  await replaceButton.click();
  await expect.element(saveButton).toBeEnabled();
  expect(disk.text).toBe("my newest notes");

  await saveButton.click();
  await replaceButton.click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(disk.text).toContain("# The plan");
});

it("saves with Enter in the path field, but does not confirm a replacement with it", async () => {
  const disk = { text: "my notes" as string | null };
  await using _screen = await openSaveDialog(disk);
  const path = page.getByRole("textbox", { name: "Workspace path" });
  await path.click();
  await userEvent.keyboard("{Enter}");
  await expect.element(replaceButton).toBeEnabled();
  await userEvent.keyboard("{Enter}");
  await expect.element(replaceButton).toBeEnabled();
  expect(disk.text).toBe("my notes");

  disk.text = null;
  await path.fill("plans/migration.md");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(disk.text).toContain("# The plan");
});

it("does not write a plan over a file it cannot read as text", async () => {
  using toast = vi.spyOn(toastManager, "add");
  await using _screen = await openSaveDialog({ text: "" });
  const failure = "binary_file";
  read.mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(new ProjectReadFileError({ cwd: "/", relativePath: "f", failure })),
    ),
  );
  await saveButton.click();
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "This file cannot be replaced from here. Choose another path.",
      }),
    ),
  );
  expect(write).not.toHaveBeenCalled();
});

it("says that Windows reserves the name when a plan cannot be saved under it", async () => {
  await using _screen = await openSaveDialog({ text: null });
  write.mockReset().mockResolvedValue(
    AsyncResult.failure(
      Cause.fail(
        new ProjectWriteFileError({
          cwd: "/",
          relativePath: "f",
          failure: "operation_failed",
          reservedName: "aux.md",
        }),
      ),
    ),
  );
  using addToast = vi.spyOn(toastManager, "add");
  await saveButton.click();
  await vi.waitFor(() =>
    expect(addToast).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.anything(),
        description: "Windows reserves the name aux.md for a device. Choose another file name.",
      }),
    ),
  );
});
