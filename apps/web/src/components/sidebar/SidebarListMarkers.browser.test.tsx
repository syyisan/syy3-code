import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SidebarSectionHeader } from "./SidebarListMarkers";

it("offers to expand a section only while it holds threads", async () => {
  const onToggle = vi.fn();
  const header = (count: number) => (
    <DndContext>
      <SortableContext items={[]}>
        <SidebarSectionHeader
          marker="settled-header"
          label="Settled"
          count={count}
          toggle={{ expanded: false, onToggle }}
        />
      </SortableContext>
    </DndContext>
  );
  await using screen = await render(header(0));
  await expect.element(screen.getByText("Settled")).toBeVisible();
  expect(screen.getByRole("button").elements()).toHaveLength(0);

  await screen.rerender(header(1));
  await screen.getByRole("button").click();
  expect(onToggle).toHaveBeenCalledOnce();
});
