import type { StoredSidebarRowLayout } from "@t3tools/client-runtime/thread-row-layout";
import type * as Context from "effect/Context";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "~/components/threadSidebarWidth";
import { updateClientSettings } from "~/hooks/useSettings";
import { dispatchedCommands, type FakeDriver } from "../../test/fakeEnvironment";
import { SIDEBAR_ROW_STATES } from "../../test/fixtures/sidebarRowStates";
import { openSidebarRowStates, sidebarRow } from "../../test/openSidebarRowStates";
import { act } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** Every mark a thread's row carries on the stock sidebar, besides the project and machine names. */
const MARKS: Readonly<Record<string, ReadonlyArray<string>>> = {
  pinned: [
    "Unpin thread",
    "Working",
    "20m",
    "Snooze thread",
    "Settle thread",
    "PR #41 - Open: Example change",
    "2 linked issues",
  ],
  input: ["Input", "Snooze thread", "Settle thread"],
  approval: ["Approval", "Settle thread"],
  guest: ["Request", "Settle thread"],
  failed: ["Failed", "Snooze thread", "Settle thread"],
  limited: ["Limited", "Snooze thread", "Settle thread"],
  done: ["Done", "Snooze thread", "Settle thread", "PR #40 - Merged: Example change"],
  subagents: ["Waiting", "10m", "Snooze thread", "Settle thread"],
  woke: ["Woke", "Dismiss Woke notification", "Snooze thread", "Settle thread"],
  naming: ["10m", "Regenerating title", "Snooze thread", "Settle thread"],
  terminal: ["10m", "1 terminal process running. Open terminal", "Settle thread"],
  draft: ["10m", "Unsent draft", "Discard draft", "Snooze thread", "Settle thread"],
  pressure: [
    "10m",
    "Using 1.00 GB while this machine is low on memory. Stopping it helps the rest.",
    "Settle thread",
  ],
  long: ["10m", "PR #18642 - Closed: Example change", "Issue ABCDEFG-12345: Login redirect loops"],
  plain: ["10m", "Snooze thread", "Settle thread"],
  "member-a": ["10m", "PR #42 - Open: Example change", "Snooze thread", "Settle thread"],
  "member-b": ["10m", "Issue APP-14: Login redirect loops", "Snooze thread", "Settle thread"],
  snoozed: ["23h", "Wake thread now"],
  settled: ["10m", "Issue APP-15: Login redirect loops", "Un-settle thread"],
};
/** Rows with their own drawing, which a layout only takes hidden items out of. */
const FIXED_ROWS = ["member-a", "member-b", "snoozed", "settled"];
const CARD_ROWS = SIDEBAR_ROW_STATES.map((thread) => thread.id).filter(
  (id) => !FIXED_ROWS.includes(id),
);

/** Every label, text and icon of a row, in any order. */
function marksOf(name: string): string[] {
  const row = sidebarRow(name)!;
  const marks: string[] = [];
  for (const element of row.querySelectorAll("*")) {
    const label = element.getAttribute("aria-label");
    if (label) marks.push(label);
    if (element instanceof SVGSVGElement) {
      marks.push(`icon:${element.getAttribute("class")?.match(/lucide-[\w-]+/)?.[0] ?? "logo"}`);
    }
    for (const node of element.childNodes) {
      if (node instanceof Text && node.data.trim()) marks.push(node.data.trim());
    }
  }
  return marks.toSorted();
}

/** A row's markup without generated ids and the inline height a switch leaves empty. */
const markupOf = (name: string) =>
  sidebarRow(name)!.innerHTML.replace(/ (id|aria-\w+|style)="[^"]*"/g, "");

const setLayout = (sidebarRowLayout: StoredSidebarRowLayout) =>
  act(() => updateClientSettings({ sidebarRowLayout }));

function useSidebarWidth(width: number) {
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  onTestFinished(() => localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY));
}

/** The stock items, moved to other lines. */
const REARRANGED = {
  "title first": {
    top: ["title", "spacer", "time"],
    middle: ["environment:wide", "spacer", "projectName", "projectIcon"],
    bottom: ["agents", "issues", "pullRequest", "terminals"],
  },
  "time inside a line": {
    top: ["projectIcon", "projectName"],
    middle: ["time", "title:wrap"],
    bottom: ["pullRequest", "issues", "spacer", "environment:wide", "terminals", "agents"],
  },
  "title last, at one height": {
    top: ["agents", "terminals", "spacer", "time"],
    middle: ["projectIcon", "projectName", "environment:wide", "issues", "pullRequest"],
    bottom: ["title"],
    keep: ["middle", "bottom"],
  },
} satisfies Record<string, StoredSidebarRowLayout>;

it("shows every mark on the stock rows and on rows arranged another way", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates();
  await expect
    .poll(() => document.querySelector('[data-testid^="sidebar-terminal-status-"]'))
    .not.toBeNull();
  await expect
    .poll(() => document.querySelector('[data-testid^="sidebar-host-pressure-"]'))
    .not.toBeNull();

  for (const [name, expected] of Object.entries(MARKS)) {
    expect(marksOf(name), name).toEqual(expect.arrayContaining([...expected]));
  }
  const names = SIDEBAR_ROW_STATES.map((thread) => thread.id);
  const stock = new Map(names.map((name) => [name, marksOf(name)]));
  const plain = markupOf("plain");
  const fixed = FIXED_ROWS.map((name) => markupOf(name));

  for (const [label, layout] of Object.entries(REARRANGED)) {
    await setLayout(layout);
    expect(markupOf("plain"), label).not.toBe(plain);
    for (const name of names) expect(marksOf(name), `${label}: ${name}`).toEqual(stock.get(name));
    expect(FIXED_ROWS.map((name) => markupOf(name))).toEqual(fixed);
  }

  // Back to the default, every row is the one it was.
  await setLayout({});
  expect(markupOf("plain")).toBe(plain);
  for (const name of names) expect(marksOf(name), name).toEqual(stock.get(name));
});

it("keeps every status when the time is hidden", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates({
    sidebarRowLayout: { top: ["projectName"], middle: ["title"], hidden: ["time"] },
  });
  for (const [name, status] of Object.entries({
    pinned: "Working",
    input: "Input",
    approval: "Approval",
    guest: "Request",
    failed: "Failed",
    limited: "Limited",
    done: "Done",
    subagents: "Waiting",
    woke: "Dismiss Woke notification",
  })) {
    expect(marksOf(name), name).toContain(status);
  }
  for (const name of ["plain", "member-a", "member-b", "settled"]) {
    expect(marksOf(name), name).not.toContain("10m");
  }
  expect(marksOf("snoozed")).toContain("23h");
  // Settling still works from the corner the time left.
  expect(marksOf("plain")).toContain("Settle thread");
});

it("leaves hidden items out of every kind of row", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates({
    sidebarRowLayout: {
      top: ["projectName", "spacer", "time"],
      middle: ["title"],
      hidden: ["projectIcon", "environment", "terminals", "pullRequest", "issues", "agents"],
    },
  });
  for (const thread of SIDEBAR_ROW_STATES) {
    const marks = marksOf(thread.id);
    expect(
      marks.filter((mark) => /^(PR #|Issue |\d linked|\d terminal|Render scenarios)/.test(mark)),
      thread.id,
    ).toEqual([]);
    expect(marks, thread.id).not.toContain("icon:logo");
  }
});

it("shows a thread's branch, worktree and running subagents once they are placed", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates();
  expect(marksOf("pinned").join()).not.toContain("feature/example");

  await setLayout({ bottom: ["branch:wide", "spacer", "subagents", "agents"] });
  expect(sidebarRow("pinned")!.textContent).toContain("feature/example");
  expect(
    sidebarRow("pinned")!.querySelector('[data-testid="thread-worktree-pinned"]'),
  ).not.toBeNull();
  expect(marksOf("subagents")).toContain("2 subagents running");
  expect(marksOf("plain").join()).not.toContain("subagent");

  await setLayout({ bottom: ["branch:compact", "spacer", "agents"] });
  expect(sidebarRow("pinned")!.textContent).not.toContain("feature/example");
  expect(
    sidebarRow("pinned")!.querySelector('[data-testid="thread-worktree-pinned"]'),
  ).not.toBeNull();
});

it("dismisses Woke where the layout puts the time", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates({
    sidebarRowLayout: { top: ["projectName"], middle: ["title"], bottom: ["time", "spacer"] },
  });
  await userEvent.click(
    page.elementLocator(sidebarRow("woke")!).getByRole("button", {
      name: "Dismiss Woke notification",
    }),
  );
  await expect
    .poll(() => dispatchedCommands())
    .toContainEqual(expect.objectContaining({ type: "thread.visit", threadId: "woke" }));
});

it("draws the stock card for a layout it does not know", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates();
  const stock = markupOf("plain");
  await setLayout({ header: ["title"], top: ["weather"], keep: ["header"] });
  expect(sidebarRow("plain")).not.toBeNull();
  expect(marksOf("plain")).toEqual(expect.arrayContaining(["Plain", "10m"]));
  await setLayout({ later: ["weather:tomorrow"] });
  expect(markupOf("plain")).toBe(stock);
});

describe.each([208, 260, 420])("at %ipx", (width) => {
  it("keeps every arranged card's items inside it", async () => {
    await page.viewport(1400, 2600);
    useSidebarWidth(width);
    await using _app = await openSidebarRowStates();
    for (const [label, layout] of Object.entries({
      ...REARRANGED,
      "everything on one line": {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: [
          "branch:wide",
          "environment:wide",
          "spacer",
          "subagents",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
        ],
      },
    })) {
      await setLayout(layout);
      for (const name of CARD_ROWS) {
        const row = sidebarRow(name)!;
        const card = row.getBoundingClientRect();
        // The content box is the height the list reserves for the row before it paints.
        const reserved = Number.parseFloat(
          getComputedStyle(row.closest("li")!).containIntrinsicBlockSize.replace("auto ", ""),
        );
        if (!label.includes("inside a line")) {
          expect(card.height, `${label}: ${name}`).toBeCloseTo(reserved, 1);
        }
        for (const item of row.querySelectorAll("button, svg, span:not(.sr-only)")) {
          const box = item.getBoundingClientRect();
          if (box.width === 0 || box.height === 0) continue;
          expect(box.bottom, `${label}: ${name}`).toBeLessThanOrEqual(card.bottom + 0.5);
          expect(box.top, `${label}: ${name}`).toBeGreaterThanOrEqual(card.top - 0.5);
        }
        const settle = [...row.querySelectorAll("button")].at(-1)!.getBoundingClientRect();
        expect(settle.right, `${label}: ${name}`).toBeLessThanOrEqual(card.right + 0.5);
      }
    }
  });
});

it("arranges two-line folder rows, whose heading names the project", async () => {
  await page.viewport(1400, 2600);
  await using _app = await openSidebarRowStates({
    boringSidebarEnabled: true,
    boringSidebarMultilineRows: true,
    sidebarWorkingShelfEnabled: false,
  });
  const stock = marksOf("done");
  await setLayout({
    top: ["projectIcon", "projectName", "spacer", "time"],
    middle: ["title", "pullRequest"],
    bottom: ["agents", "spacer", "branch:wide", "environment:compact"],
  });
  // The machine's name moved into its icon's label, and the placed branch is new.
  expect(marksOf("done")).toEqual([...stock, "main"].toSorted());
  const row = sidebarRow("done")!;
  const [titleLine, metaLine] = [...row.children];
  expect(titleLine!.querySelector('[aria-label^="PR #40"]')).not.toBeNull();
  expect(metaLine!.querySelector('[aria-label="Render scenarios"]')).not.toBeNull();
});
