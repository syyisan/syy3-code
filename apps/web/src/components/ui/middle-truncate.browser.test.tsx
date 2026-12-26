import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { MiddleTruncate } from "./middle-truncate";

import "~/index.css";

const narrow = (value: string) => (
  <div style={{ width: 80 }}>
    <MiddleTruncate value={value} className="w-full" />
  </div>
);

describe("MiddleTruncate", () => {
  it("does not clip a short value that replaces a truncated one", async () => {
    await using screen = await render(narrow("t3/investigate-release-build-times"));
    const label = () => screen.container.querySelector("[title] > span");
    await expect.poll(() => label()?.hasAttribute("data-overflow")).toBe(true);

    await screen.rerender(narrow("main"));

    expect(label()).toHaveTextContent("main");
    expect(label()).not.toHaveAttribute("data-overflow");
    expect(label()).toHaveStyle({ clipPath: "none" });
  });

  it("fits every head mounted in the same commit", async () => {
    const values = ["t3/investigate-release-build-times", "t3/remove-stale-worktree-branches"];
    await using screen = await render(
      <>
        {values.map((value) => (
          <div key={value}>{narrow(value)}</div>
        ))}
      </>,
    );
    const heads = () => [
      ...screen.container.querySelectorAll<HTMLElement>("[title] > span:first-child"),
    ];

    await vi.waitFor(() =>
      expect(heads().filter((head) => head.hasAttribute("data-overflow"))).toHaveLength(2),
    );
  });

  it.each([
    ["Fix the sidebar", 7],
    ["report\u2003\u2003draft.txt", 9],
  ])("renders %j split as wide as whole", async (value, tail) => {
    await using screen = await render(
      <div>
        <MiddleTruncate value={value} tail={tail} data-testid="split" />
        <span data-testid="whole" className="whitespace-nowrap">
          {value}
        </span>
      </div>,
    );
    const width = (id: string) => screen.getByTestId(id).element().getBoundingClientRect().width;

    expect(width("split")).toBeCloseTo(width("whole"), 0);
  });

  it("keeps the raw value's tail when collapsing its spaces", async () => {
    await using screen = await render(<MiddleTruncate value={"longprefix a  b.txt"} />);

    expect(screen.container.querySelector("[title] > span:last-child")?.textContent).toBe(
      "x a b.txt",
    );
  });

  it("cuts at the same letter inside a scaled popup", async () => {
    const value = "t3/investigate-release-build-times";
    await using screen = await render(
      <>
        <div>{narrow(value)}</div>
        <div style={{ transform: "scale(0.5)" }}>{narrow(value)}</div>
      </>,
    );
    const slacks = () =>
      [...screen.container.querySelectorAll<HTMLElement>("[title] > span:first-child")].map(
        (head) => Number.parseFloat(head.style.clipPath.split(" ")[1] ?? ""),
      );

    await expect.poll(() => slacks()[0]).toBeGreaterThan(0);
    expect(slacks()[1]).toBeCloseTo(slacks()[0]!, 0);
  });

  it("cuts a right-to-left name at its end and keeps a path left to right", async () => {
    const name = "مشروع تجريبي طويل جدا للاختبار";
    const path = "مجلد/src/components/very-long-file-name.ts";
    await using screen = await render(
      <div style={{ width: 80 }}>
        <MiddleTruncate dir="auto" value={name} data-testid="name" />
        <MiddleTruncate value={path} data-testid="path" />
      </div>,
    );

    const nameLabel = screen.getByTestId("name").element();
    const closingWord = document.createRange();
    const walker = document.createTreeWalker(nameLabel, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const start = node.textContent?.indexOf("للاختبار") ?? -1;
      if (start < 0) continue;
      closingWord.setStart(node, start);
      closingWord.setEnd(node, node.textContent!.length);
    }
    expect(closingWord.toString()).toBe("للاختبار");
    expect(closingWord.getBoundingClientRect().right).toBeLessThan(
      nameLabel.getBoundingClientRect().left,
    );
    const pathLabel = screen.getByTestId("path").element();
    expect(getComputedStyle(pathLabel).direction).toBe("ltr");
    expect(pathLabel.lastElementChild).toHaveTextContent("name.ts");
  });
});
