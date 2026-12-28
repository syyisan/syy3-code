import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

const rect = (top: number, bottom = top + 20) => ({ top, bottom, left: 0, width: 600 }) as DOMRect;

// A file whose first readable row under the sticky header is `topLineNumber`.
function renderedFile(topLineNumber: number) {
  const row = {
    getAttribute: (name: string) =>
      name === "data-line" ? String(topLineNumber) : "change-addition",
    closest: () => null,
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
  return {
    id: "notes.txt",
    element: {
      getBoundingClientRect: () => rect(-500, 2000),
      shadowRoot: { elementFromPoint: () => ({ closest: () => row }) },
    } as unknown as HTMLElement,
  };
}

function splitRow(lineNumber: number, lineType: string, pane: "deletions" | "additions") {
  return {
    getAttribute: (name: string) => (name === "data-line" ? String(lineNumber) : lineType),
    closest: (selector: string) =>
      selector === (pane === "deletions" ? "[data-deletions]" : "[data-additions]") ? {} : null,
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
}

function splitViewer(hits: Partial<Record<number, ReturnType<typeof splitRow>>>) {
  const instance = {
    scrollHeight: 10_000,
    height: 500,
    scrollTop: 644,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () => [
      {
        id: "notes.txt",
        element: {
          getBoundingClientRect: () => rect(-500, 2000),
          shadowRoot: {
            elementFromPoint: (x: number) => {
              const row = hits[x];
              return row ? { closest: () => row } : { closest: () => null };
            },
          },
        } as unknown as HTMLElement,
      },
    ],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () => ({ getBoundingClientRect: () => rect(0) }) as unknown as HTMLElement,
  };
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
    },
  };
}

function viewer(scrollHeight: number, height = 500, topLineNumber: number | null = null) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () =>
      topLineNumber === null ? [{ id: "notes.txt" }] : [renderedFile(topLineNumber)],
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () =>
      topLineNumber === null
        ? undefined
        : ({ getBoundingClientRect: () => rect(0) } as unknown as HTMLElement),
  };
  // Where Pierre lands each request: an item target at its top less the offset, clamped.
  const scrolls: number[] = [];
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    scrolls,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
      if (target.type !== "item") return;
      const top = 120 - (target.offset ?? 0);
      scrolls.push(Math.max(0, Math.min(top, instance.scrollHeight - instance.height)));
    },
  };
}

function mount(
  scopeKey: string,
  view: Parameters<ReturnType<typeof createCodeViewScrollRestore>["attach"]>[0],
  settled = true,
  loadMore: (() => void) | null = null,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore);
  restore.attach(view);
  return restore;
}

describe("createCodeViewScrollRestore", () => {
  // 9500 is the very end and 9469 sits within the last sticky header's height of it.
  it.each([4000, 9469, 9500])(
    "puts a remounted viewer back at its scope's position %i, not another scope's",
    (scrollTop) => {
      const first = viewer(10_000);
      mount(`thread-a-${scrollTop}`, first).onScroll(scrollTop, first.instance);
      const other = viewer(10_000);
      mount(`thread-b-${scrollTop}`, other).onScroll(1200, other.instance);

      const again = viewer(10_000);
      mount(`thread-a-${scrollTop}`, again);
      expect(again.scrolls).toEqual([scrollTop]);
    },
  );

  // Rows not drawn since the remount, such as review threads, have estimated heights.
  it("puts a remounted viewer back at the line it left, not the same offset", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("line-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  it("loads more files until the position is reachable, then gives up once none remain", () => {
    const first = viewer(10_000);
    mount("thread-c", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-c", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(loading.scrolls).toEqual([]);
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.flush();
    restore.flush();
    expect(loading.scrolls).toEqual([4000]);

    const shrunk = viewer(2000);
    const settling = mount("thread-c", shrunk, false);
    settling.flush();
    expect(shrunk.scrolls).toEqual([]);
    settling.update("thread-c", true, null);
    settling.flush();
    expect(shrunk.scrolls).toEqual([1500]);
  });

  it("keeps loading but stays where the user scrolls while the saved position is pending", () => {
    const first = viewer(10_000);
    mount("thread-e", first).onScroll(4000, first.instance);

    const loading = viewer(700);
    let batches = 0;
    const restore = mount("thread-e", loading, false, () => {
      batches += 1;
    });
    restore.onScroll(0, loading.instance);
    restore.onScroll(150, loading.instance);
    restore.onScroll(0, loading.instance);
    restore.flush();
    expect(batches).toBe(2);
    loading.instance.scrollHeight = 10_000;
    restore.update("thread-e", true, null);
    restore.flush();
    expect(loading.scrolls).toEqual([]);

    const again = viewer(10_000);
    mount("thread-e", again);
    expect(again.scrolls).toEqual([]);
  });

  it("forgets a position that a reveal or collapsing every file replaced", () => {
    const first = viewer(10_000);
    const restore = mount("thread-d", first);
    restore.onScroll(4000, first.instance);
    restore.discard();

    const again = viewer(10_000);
    mount("thread-d", again);
    expect(again.scrolls).toEqual([]);
  });

  it("anchors split diff scroll restore to the additions pane when the midpoint hits the gutter", () => {
    const first = splitViewer({ 450: splitRow(24, "change-addition", "additions") });
    const left = mount("split-add", first);
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(10_160);
    mount("split-add", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 24, side: "additions", align: "start" },
    ]);
  });

  it("falls back to the deletions pane and keeps its side for a context row", () => {
    const first = splitViewer({ 150: splitRow(9, "context", "deletions") });
    const left = mount("split-ctx-del", first);
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(10_160);
    mount("split-ctx-del", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 9, side: "deletions", align: "start" },
    ]);
  });
});
