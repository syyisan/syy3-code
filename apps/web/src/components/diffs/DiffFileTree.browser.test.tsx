import { FileTree } from "@pierre/trees";
import { orderDiffFilesForReview } from "@t3tools/client-runtime/diff-file-order";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DiffFileTree, type DiffFileTreeEntry } from "./DiffFileTree";

const FOLDERS = 300;

it("expands every folder without asking the tree about all folders for each one", async () => {
  // Two levels, so flattening empty folders cannot merge them into one.
  const entries: DiffFileTreeEntry[] = Array.from({ length: FOLDERS }, (_, index) => [
    { path: `package-${index}/a.ts`, status: "modified" as const },
    { path: `package-${index}/lib/b.ts`, status: "modified" as const },
  ]).flat();
  using getItem = vi.spyOn(FileTree.prototype, "getItem");
  await using _screen = await render(
    <div className="flex h-[600px] flex-col">
      <DiffFileTree entries={entries} onSelectFile={() => {}} ariaLabel="Changed files" />
    </div>,
  );
  const collapseAll = page.getByRole("button", { name: "Collapse all folders" });
  await expect.element(collapseAll).toBeVisible();
  await userEvent.click(collapseAll);
  const expandAll = page.getByRole("button", { name: "Expand all folders" });
  await expect.element(expandAll).toBeVisible();
  getItem.mockClear();
  await userEvent.click(expandAll);
  await expect.element(page.getByRole("button", { name: "Collapse all folders" })).toBeVisible();
  // Each of the expansions used to look up the folders again from the first one, so the lookups
  // grew with the square of the folder count (hundreds of thousands at 600 folders).
  expect(getItem.mock.calls.length).toBeLessThan(FOLDERS * 2 * 20);
});

it("lists files in review order rather than alphabetically", async () => {
  const entries = orderDiffFilesForReview(["a.test.ts", "z/b.ts", "m.ts"], (path) => path).map(
    (path) => ({ path, status: "modified" as const }),
  );
  await using screen = await render(
    <div className="flex h-[600px] flex-col">
      <DiffFileTree entries={entries} onSelectFile={() => {}} ariaLabel="Changed files" />
    </div>,
  );
  await expect.element(screen.getByRole("treeitem", { name: /a\.test\.ts/ })).toBeVisible();
  const rows = screen
    .getByRole("treeitem")
    .elements()
    .map((row) => row.getAttribute("aria-label"));
  expect(rows).toEqual(["m.ts", "z", "b.ts", "a.test.ts"]);
});

function findTreeRow(path: string): HTMLElement | null {
  for (const host of document.querySelectorAll("*")) {
    const row = host.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
    if (row) return row;
  }
  return null;
}

const tree = (
  <div className="flex h-[400px] w-[300px]">
    <DiffFileTree
      ariaLabel="Files"
      expansionKey="pull-request"
      entries={[
        { path: "src/alpha/one.ts", status: "modified" },
        { path: "src/beta/two.ts", status: "modified" },
      ]}
      onSelectFile={() => {}}
    />
  </div>
);

it("comes back with the folders it left collapsed when remounted under the same key", async () => {
  {
    await using _screen = await render(tree);
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).not.toBeNull());
    findTreeRow("src/beta/")!.click();
    await vi.waitFor(() => expect(findTreeRow("src/beta/two.ts")).toBeNull());
  }

  await using _screen = await render(tree);
  await vi.waitFor(() => expect(findTreeRow("src/alpha/one.ts")).not.toBeNull());
  expect(findTreeRow("src/beta/")).not.toBeNull();
  expect(findTreeRow("src/beta/two.ts")).toBeNull();
});

it("forgets collapsed folders once many other pull requests were viewed, unless still shown", async () => {
  const forKey = (expansionKey: string) => (
    <div className="flex h-[200px] w-[300px]">
      <DiffFileTree
        key={expansionKey}
        ariaLabel={expansionKey}
        expansionKey={expansionKey}
        entries={[{ path: `${expansionKey}/${expansionKey}.ts`, status: "modified" }]}
        onSelectFile={() => {}}
      />
    </div>
  );
  const collapse = async (key: string) => {
    await vi.waitFor(() => expect(findTreeRow(`${key}/${key}.ts`)).not.toBeNull());
    findTreeRow(`${key}/`)!.click();
    await vi.waitFor(() => expect(findTreeRow(`${key}/${key}.ts`)).toBeNull());
  };
  const withShown = (others: ReadonlyArray<string>) => (
    <>
      {forKey("shown")}
      {others.map(forKey)}
    </>
  );
  {
    await using screen = await render(withShown(["left"]));
    await collapse("shown");
    await collapse("left");
    for (let batch = 0; batch < 5; batch++) {
      const others = Array.from({ length: 25 }, (_, index) => `other${batch}-${index}`);
      await screen.rerender(withShown(others));
      await Promise.all(others.map(collapse));
    }
  }

  await using _screen = await render(withShown(["left"]));
  await vi.waitFor(() => expect(findTreeRow("left/left.ts")).not.toBeNull());
  expect(findTreeRow("shown/")).not.toBeNull();
  expect(findTreeRow("shown/shown.ts")).toBeNull();
});

it("keeps a collapsed folder from a later page collapsed when that page loads again after a remount", async () => {
  const firstPage = [
    { path: "early/one.ts", status: "modified" as const },
    { path: "other/two.ts", status: "modified" as const },
  ];
  const allPages = [
    ...firstPage,
    { path: "late/a.ts", status: "modified" as const },
    { path: "late/b.ts", status: "modified" as const },
  ];
  const paged = (entries: typeof allPages) => (
    <div className="flex h-[400px] w-[300px]">
      <DiffFileTree
        ariaLabel="Files"
        expansionKey="paged-pull-request"
        entries={entries}
        onSelectFile={() => {}}
      />
    </div>
  );
  {
    await using screen = await render(paged(firstPage));
    await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
    await screen.rerender(paged(allPages));
    await vi.waitFor(() => expect(findTreeRow("late/a.ts")).not.toBeNull());
    findTreeRow("late/")!.click();
    await vi.waitFor(() => expect(findTreeRow("late/a.ts")).toBeNull());
  }

  await using screen = await render(paged(firstPage));
  await vi.waitFor(() => expect(findTreeRow("early/one.ts")).not.toBeNull());
  await screen.rerender(paged(allPages));
  await vi.waitFor(() => expect(findTreeRow("late/")).not.toBeNull());
  expect(findTreeRow("late/a.ts")).toBeNull();
});
