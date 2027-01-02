import { describe, expect, it } from "vite-plus/test";
import { render } from "../../test/render";
import { createSidebarListMotion } from "./Sidebar.motion";

function createList(container: HTMLElement) {
  const viewport = document.createElement("div");
  viewport.dataset.slot = "scroll-area-viewport";
  viewport.style.cssText = "height: 200px; overflow-y: auto; overflow-anchor: none";
  const list = document.createElement("ul");
  list.style.cssText = "position: relative; margin: 0; padding: 0; list-style: none";
  const rows = Array.from({ length: 10 }, () => {
    const row = document.createElement("li");
    row.style.height = "64px";
    list.append(row);
    return row;
  });
  viewport.append(list);
  container.append(viewport);
  const motion = createSidebarListMotion(list);
  motion.update(false);
  const scroll = (top: number) => {
    viewport.scrollTop = top;
    viewport.dispatchEvent(new Event("scroll"));
  };
  return { viewport, list, rows, motion, scroll };
}

describe("sidebar list motion", () => {
  it("slides rows above a removal at the bottom instead of jumping with the scroll clamp", async () => {
    await using screen = await render(null);
    const { viewport, rows, motion, scroll } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    scroll(viewport.scrollHeight);
    const above = rows[7]!;
    const before = above.getBoundingClientRect().top;

    rows[8]!.remove();
    motion.update(true);
    for (const animation of above.getAnimations()) animation.pause();

    expect(above.getBoundingClientRect().top).toBe(before);
  });

  it("slides only the rows that pass near the visible part of the list", async () => {
    await using screen = await render(null);
    const { list, rows, motion } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };

    // The last row comes to the top, so all ten move; the view shows about three.
    list.prepend(rows[9]!);
    motion.update(true);
    const sliding = rows.filter((row) => row.getAnimations().length > 0);

    expect(sliding).toEqual([...rows.slice(0, 7), rows[9]]);
  });

  it("leaves rows far below the view alone when they come, go or are dropped", async () => {
    await using screen = await render(null);
    const { list, rows, motion } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    const added = document.createElement("li");
    added.style.height = "64px";

    rows[9]!.remove();
    list.append(added);
    motion.update(true);
    expect(list.getAnimations({ subtree: true })).toEqual([]);
    expect([...list.children]).toEqual([...rows.slice(0, 9), added]);

    motion.release();
    list.insertBefore(added, rows[8]!);
    motion.update(false);
    expect(list.getAnimations({ subtree: true })).toEqual([]);
  });

  it("shows a row once when its group reopens before the row finished fading out", async () => {
    await using screen = await render(null);
    const { list, rows, motion } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    const makeRow = () => {
      const row = document.createElement("li");
      row.style.height = "64px";
      row.innerHTML = '<div data-sidebar-row="local:thread"></div>';
      return row;
    };
    const first = makeRow();
    list.insertBefore(first, rows[1]!);
    motion.update(false);
    first.remove();
    motion.update(true);
    expect(list.querySelectorAll('[data-sidebar-row="local:thread"]')).toHaveLength(1);

    const returned = makeRow();
    list.insertBefore(returned, rows[1]!);
    motion.update(true);

    expect([...list.querySelectorAll('[data-sidebar-row="local:thread"]')]).toEqual([
      returned.firstElementChild,
    ]);
  });

  it("keeps the release scroll position after a reorder at the bottom of the list", async () => {
    await using screen = await render(null);
    const { viewport, list, motion, scroll } = createList(screen.container);
    using _motion = { [Symbol.dispose]: () => motion.dispose() };
    const restingMax = viewport.scrollHeight - viewport.clientHeight;
    scroll(restingMax);

    const reorder = async () => {
      motion.suspend();
      const overflow = document.createElement("li");
      overflow.style.cssText = "position: absolute; bottom: -120px; height: 1px; width: 1px";
      list.append(overflow);
      motion.update(false);
      const dragMax = viewport.scrollHeight - viewport.clientHeight;
      scroll(viewport.scrollTop + 64);
      const releaseTop = viewport.scrollTop;
      motion.release();
      overflow.remove();
      list.insertBefore(list.lastElementChild!, list.children[7]!);
      motion.update(false);
      await Promise.allSettled(
        list.getAnimations({ subtree: true }).map((animation) => animation.finished),
      );
      expect(viewport.scrollTop).toBe(releaseTop);
      return dragMax;
    };

    const dragMax = await reorder();
    expect(await reorder()).toBeLessThanOrEqual(dragMax);
    scroll(restingMax - 100);
    expect(viewport.scrollTop).toBe(restingMax - 100);
    expect(viewport.scrollHeight - viewport.clientHeight).toBe(restingMax);
  });
});
