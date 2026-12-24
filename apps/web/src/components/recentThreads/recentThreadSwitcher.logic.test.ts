import { assert, describe, it } from "vite-plus/test";

import {
  openSwitcher,
  switcherKeyEvent,
  tapTarget,
  updateSwitcher,
  type SwitcherOpen,
} from "./recentThreadSwitcher.logic";

const keys = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
const cold = { backwards: false, covered: false, ownCount: 0 };

function opened(order: readonly string[], options = cold): SwitcherOpen {
  const { state } = openSwitcher(order, options);
  assert.isNotNull(state);
  return state!;
}

describe("openSwitcher", () => {
  it("taps to the previous thread, or to the covered one", () => {
    assert.strictEqual(tapTarget(keys(4), cold), "t1");
    assert.strictEqual(tapTarget(keys(3), { ...cold, backwards: true, covered: true }), "t0");
    assert.strictEqual(tapTarget(["a"], { ...cold, covered: true }), "a");
    assert.isNull(tapTarget(["a"], cold));
    assert.isNull(tapTarget([], cold));
  });

  it("goes back to the oldest of this window's visits, else to the last row", () => {
    assert.equal(opened(keys(10), { ...cold, backwards: true, ownCount: 3 }).highlight, 2);
    assert.equal(opened(keys(10), { ...cold, backwards: true, ownCount: 1 }).highlight, 9);
  });
});

describe("updateSwitcher", () => {
  it("tabs both ways with wrapping and shows the list", () => {
    const state = opened(keys(3));
    const next = updateSwitcher(state, { type: "tab", backwards: false }).state!;
    assert.equal(next.highlight, 2);
    assert.isTrue(next.shown);
    assert.equal(updateSwitcher(next, { type: "tab", backwards: false }).state!.highlight, 0);
    const first = updateSwitcher(state, { type: "tab", backwards: true }).state!;
    assert.equal(updateSwitcher(first, { type: "tab", backwards: true }).state!.highlight, 2);
  });
});

describe("a thread that can no longer be opened", () => {
  const without = (state: SwitcherOpen, ...gone: string[]) =>
    updateSwitcher(state, {
      type: "retain",
      openable: new Set(state.order.filter((key) => !gone.includes(key))),
    }).state;

  it("hands its highlight to the next row, or to the last one", () => {
    const state = { ...opened(keys(4)), highlight: 2 };
    assert.deepInclude(without(state, "t2"), { order: ["t0", "t1", "t3"], highlight: 2 });
    assert.deepInclude(without({ ...state, highlight: 3 }, "t3"), { highlight: 2 });
    assert.deepInclude(without(state, "t1"), { order: ["t0", "t2", "t3"], highlight: 1 });
    assert.strictEqual(without(state), state);
    assert.isNull(without(state, ...keys(4)));
  });

  it("leaves the first row to switch to once the current thread is gone", () => {
    const state = without(opened(keys(3)), "t0", "t1")!;
    assert.strictEqual(updateSwitcher(state, { type: "commit" }).switchTo, "t2");
  });
});

it("commits when the Ctrl release was missed", () => {
  const event = { key: "Tab", ctrlKey: false, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, null), { type: "commit" });
});

it("cycles when Ctrl+Enter is bound to the next thread", () => {
  const event = { key: "Enter", ctrlKey: true, shiftKey: false };
  assert.deepEqual(switcherKeyEvent(event, "thread.recent.next"), {
    type: "tab",
    backwards: false,
  });
});
