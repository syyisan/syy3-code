import { describe, expect, it } from "vite-plus/test";

import { ScopedViewState } from "./scopedViewState";

describe("ScopedViewState", () => {
  it("forgets the least recently used scope past the limit", () => {
    const state = new ScopedViewState<number>(2);
    state.set("a", 1);
    state.set("b", 2);
    state.get("a");
    state.set("c", 3);

    expect([state.get("a"), state.get("b"), state.get("c")]).toEqual([1, undefined, 3]);
  });

  it("keeps a scope until every view that retains it has let go", () => {
    const state = new ScopedViewState<number>(1);
    state.set("open", 1);
    const releaseFirst = state.retain("open");
    const releaseSecond = state.retain("open");

    state.set("a", 2);
    expect(state.get("open")).toBe(1);
    releaseFirst();
    state.set("b", 3);
    expect([state.get("open"), state.get("a")]).toEqual([1, undefined]);
    releaseSecond();
    state.set("c", 4);
    expect([state.get("open"), state.get("b"), state.get("c")]).toEqual([undefined, undefined, 4]);
  });
});
