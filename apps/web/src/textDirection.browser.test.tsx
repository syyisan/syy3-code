import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../test/render";
import { Input } from "./components/ui/input";
import { Textarea } from "./components/ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./components/ui/tooltip";

function rectOf(element: Element, text: string) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const start = walker.currentNode.textContent?.indexOf(text) ?? -1;
    if (start < 0) continue;
    const range = document.createRange();
    range.setStart(walker.currentNode, start);
    range.setEnd(walker.currentNode, start + text.length);
    return range.getBoundingClientRect();
  }
  throw new Error(`"${text}" is not in the element`);
}

function isInside(inner: DOMRect, outer: DOMRect) {
  return inner.left >= outer.left - 1 && inner.right <= outer.right + 1;
}

it.each(["truncate", "line-clamp-1"])("%s keeps the opening word of each language", async (cut) => {
  await using screen = await render(
    <div className="text-sm" style={{ width: 120 }}>
      <div className={cut} data-testid="rtl">
        مشروع تجريبي طويل جدا للاختبار النهائي
      </div>
      <div className={cut} data-testid="ltr">
        Project with a long name to cut off
      </div>
      <div className={cut} data-testid="japanese">
        長い名前のプロジェクトを途中で切って表示する
      </div>
    </div>,
  );
  const box = (id: string) => screen.getByTestId(id).element();

  const arabic = box("rtl");
  const opening = rectOf(arabic, "مشروع");
  expect(isInside(opening, arabic.getBoundingClientRect())).toBe(true);
  expect(opening.right).toBeCloseTo(arabic.getBoundingClientRect().right, 0);
  expect(rectOf(arabic, "تجريبي").right).toBeLessThanOrEqual(opening.left + 1);

  for (const [id, word] of [
    ["ltr", "Project"],
    ["japanese", "長い"],
  ] as const) {
    expect(rectOf(box(id), word).left).toBeCloseTo(box(id).getBoundingClientRect().left, 0);
  }
});

it("keeps cut-off code and explicit directions as they are", async () => {
  const path = "مجلد/src/index.ts";
  await using screen = await render(
    <div style={{ width: 400 }}>
      <div className="truncate font-mono" data-testid="mono">
        {path}
      </div>
      <code>
        <span className="block truncate" data-testid="code">
          {path}
        </span>
      </code>
      <div className="truncate" dir="ltr" data-testid="explicit">
        {path}
      </div>
    </div>,
  );

  for (const id of ["mono", "code", "explicit"]) {
    const element = screen.getByTestId(id).element();
    expect(rectOf(element, "مجلد").left).toBeCloseTo(element.getBoundingClientRect().left, 0);
  }
});

it("types prose fields in the direction of their text and code fields left to right", async () => {
  await using screen = await render(
    <>
      <Input aria-label="Name" defaultValue="مشروع" />
      <Input aria-label="Path" font="mono" defaultValue="مجلد/src" />
      <Input aria-label="English" defaultValue="Project" />
      <Textarea aria-label="Notes" defaultValue="שלום עולם" />
    </>,
  );
  const direction = (name: string) =>
    getComputedStyle(screen.getByRole("textbox", { name }).element()).direction;

  expect(direction("Name")).toBe("rtl");
  expect(direction("Path")).toBe("ltr");
  expect(direction("English")).toBe("ltr");
  expect(direction("Notes")).toBe("rtl");
});

it("reads a plain tooltip in the direction of its text", async () => {
  await using _screen = await render(
    <Tooltip open>
      <TooltipTrigger render={<button type="button">Open</button>} />
      <TooltipPopup>שלום עולם API</TooltipPopup>
    </Tooltip>,
  );
  const popup = page.getByText("שלום עולם API", { exact: true });
  await expect.element(popup).toBeVisible();
  expect(rectOf(popup.element(), "API").right).toBeLessThanOrEqual(
    rectOf(popup.element(), "שלום").left,
  );
});
