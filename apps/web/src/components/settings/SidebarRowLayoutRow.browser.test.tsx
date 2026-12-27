import { describe, expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { DEFAULT_SIDEBAR_ROW_LAYOUT, storedSidebarRowLayout } from "../sidebar/sidebarRowLayout";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";

// Each test drags the spacer before the project name, which the next one would otherwise start with.
const resetLayout = () =>
  updateClientSettings({ sidebarRowLayout: storedSidebarRowLayout(DEFAULT_SIDEBAR_ROW_LAYOUT) });

const openEditor = async (screen: Awaited<ReturnType<typeof render>>) => {
  await userEvent.click(screen.getByRole("button", { name: "Customize" }));
  const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
  await expect.element(dialog).toBeVisible();
  return dialog;
};
const itemsOn = (line: string) =>
  [...document.querySelectorAll<HTMLElement>(`[data-layout-item-line=${line}]`)].map(
    (item) => item.dataset.layoutKey,
  );
const stored = () => getClientSettings().sidebarRowLayout;

describe("SidebarRowLayoutRow", () => {
  // A release outside the dialog leaves its outside-press handler armed, and the next click inside
  // closes the dialog.
  it("releases a dragged layout item inside the dialog", async () => {
    // At the default narrow viewport the overlay ends up away from the pointer, so the release
    // never lands on it.
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const releases: EventTarget[] = [];
    const record = (event: MouseEvent) => {
      if (event.target) releases.push(event.target);
    };
    document.addEventListener("mouseup", record, true);
    try {
      await userEvent.dragAndDrop(
        dialog.getByRole("button", { name: "Move Spacer" }).first(),
        dialog.getByRole("button", { name: "Move Project name" }),
        { steps: 10 },
      );
    } finally {
      document.removeEventListener("mouseup", record, true);
    }

    const topLine = [
      ...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
    ];
    expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
      "projectIcon",
      "spacer-0",
      "projectName",
      "time",
    ]);
    expect(releases).toHaveLength(1);
    expect(dialog.element().contains(releases[0] as Node)).toBe(true);
  });

  it("drops at the release point when the last move has not rendered yet", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const center = (element: Element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    };
    const spacerChip = dialog.getByRole("button", { name: "Move Spacer" }).first();
    const spacer = spacerChip.element();
    const from = center(spacer);
    const to = center(dialog.getByRole("button", { name: "Move Project name" }).element());
    const pointer = (type: string, point: { x: number; y: number }, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: point.x,
        clientY: point.y,
      });

    spacer.dispatchEvent(pointer("pointerdown", from, 1));
    spacer.dispatchEvent(pointer("pointermove", { x: from.x - 10, y: from.y }, 1));
    await expect.element(spacerChip).toHaveAttribute("aria-pressed", "true");
    // Move and release in one task, so no render reports the move before the drop.
    const under = document.elementFromPoint(to.x, to.y)!;
    under.dispatchEvent(pointer("pointermove", to, 1));
    under.dispatchEvent(pointer("pointerup", to, 0));

    await vi.waitFor(() => {
      const topLine = [
        ...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
      ];
      expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
        "projectIcon",
        "spacer-0",
        "projectName",
        "time",
      ]);
    });
  });

  it("moves items with the arrow keys, keeps them focused, and saves the change", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    const provider = dialog.getByRole("button", { name: "Move Provider" });
    (provider.element() as HTMLElement).focus();

    await userEvent.keyboard("{ArrowUp}");
    await expect.element(provider).toHaveFocus();
    expect(itemsOn("middle")).toEqual(["title", "agents"]);
    expect(stored().middle).toEqual(["title:truncate", "agents"]);
    await expect
      .element(dialog.getByText("Provider moved to Middle, position 2 of 2."))
      .toBeInTheDocument();

    // The title is the one item a row cannot do without.
    (dialog.getByRole("button", { name: "Move Thread title" }).element() as HTMLElement).focus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(itemsOn("bottom")).toContain("title");
    expect(itemsOn("hidden")).not.toContain("title");
  });

  it("puts a dragged item back on Escape and leaves the dialog open", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    const chip = dialog.getByRole("button", { name: "Move Project name" });
    await userEvent.hover(chip);
    await commands.pointerDown();
    try {
      await userEvent.hover(dialog.getByRole("group", { name: "Hidden" }));
      await expect.element(chip).toHaveAttribute("aria-pressed", "true");
      await userEvent.keyboard("{Escape}");
      await expect.element(chip).not.toHaveAttribute("aria-pressed", "true");
    } finally {
      await commands.pointerUp();
    }
    await expect.element(dialog).toBeVisible();
    expect(stored()).toEqual({});
    await expect.element(page.getByText("Put Project name back.")).toBeInTheDocument();
  });

  it("says where a drag ended, and redraws the preview with the sidebar's own row", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    const cards = () => dialog.getByTestId("sidebar-row-card").elements();
    expect(cards()).toHaveLength(8);
    expect(cards()[0]!.textContent).toContain("syy3code");

    await userEvent.dragAndDrop(
      dialog.getByRole("button", { name: "Move Project name" }),
      dialog.getByRole("group", { name: "Hidden" }),
      { steps: 10 },
    );
    await expect.element(page.getByText("Dropped Project name.")).toBeInTheDocument();
    expect(itemsOn("hidden")).toContain("projectName");
    expect(cards()).toHaveLength(8);
    expect(cards()[0]!.textContent).not.toContain("syy3code");
    // A sample row's own controls do nothing: a click only selects it.
    await userEvent.hover(dialog.getByTestId("sidebar-row-card").first());
    await userEvent.click(dialog.getByRole("button", { name: "Settle thread" }).first());
    await expect
      .element(dialog.getByTestId("sidebar-row-card").first())
      .toHaveAttribute("aria-current");
    expect(cards()).toHaveLength(8);
  });

  it("opens no details for the preview's made-up pull requests and issues", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    for (const badge of [
      dialog.getByRole("button", { name: /linked issues$/ }).first(),
      dialog.getByRole("link", { name: /^PR #/ }).first(),
    ]) {
      await expect.element(badge).toHaveAttribute("data-trigger-disabled");
    }
    await expect
      .element(dialog.getByRole("button", { name: "Settle thread" }).first())
      .not.toHaveAttribute("data-trigger-disabled");
  });

  it("sets an item's look and the row height, and resets all of it", async () => {
    await page.viewport(1280, 900);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    const reset = dialog.getByRole("button", { name: "Reset", exact: true });
    await expect.element(reset).toBeDisabled();

    await userEvent.click(dialog.getByRole("button", { name: "Show Thread title as" }));
    await userEvent.click(page.getByRole("menuitemradio", { name: "Wrap to two lines" }));
    await userEvent.click(dialog.getByRole("radio", { name: "Same height" }));
    expect(stored().middle).toEqual(["title:wrap"]);
    expect(stored().keep).toEqual(["middle", "bottom"]);

    await userEvent.click(reset);
    expect(stored()).toEqual({});
    await expect.element(dialog.getByRole("button", { name: "Done" })).toHaveFocus();
    await userEvent.click(dialog.getByRole("button", { name: "Done" }));
    await expect.element(dialog).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Reset sidebar thread rows to default" }).query(),
    ).toBeNull();
  });

  it("fits a phone's width", async () => {
    await page.viewport(390, 844);
    await resetLayout();
    await using screen = await render(<SidebarRowLayoutRow />);
    const dialog = await openEditor(screen);
    for (const line of ["Top", "Middle", "Bottom", "Hidden"]) {
      const lane = dialog.getByRole("group", { name: line }).element().getBoundingClientRect();
      expect(lane.left).toBeGreaterThanOrEqual(0);
      expect(lane.right).toBeLessThanOrEqual(390);
    }
    for (const item of document.querySelectorAll("[data-layout-key]")) {
      expect(item.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    }
    for (const card of dialog.getByTestId("sidebar-row-card").elements()) {
      expect(card.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    }
  });
});
