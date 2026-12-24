import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import EpubViewer from "./EpubViewer";
import OfficeViewer from "./OfficeViewer";
import type { OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol";
import "~/index.css";

type Book = Extract<OfficeWorkerResult, { type: "epub" }>;

function Reader(props: Partial<Book>) {
  const [response, setResponse] = useState<Extract<
    OfficeWorkerResult,
    { type: "epub-page" }
  > | null>(null);
  const loadPage = (index: number) =>
    setResponse({ type: "epub-page", index, result: { html: `<p>Chapter ${index + 1}</p>` } });
  return (
    <div className="flex h-[300px] w-[320px]">
      <EpubViewer
        name="book.epub"
        book={{
          type: "epub",
          first: 0,
          rtl: false,
          chapters: [
            { title: "First", linear: true },
            { title: "Last", linear: true },
          ],
          contents: [],
          ...props,
        }}
        response={response}
        sizeBytes={undefined}
        loadPage={loadPage}
      />
    </div>
  );
}

it.each([
  { button: "Next chapter", from: 0, presses: 1 },
  { button: "Previous chapter", from: 1, presses: 1 },
  { button: "Decrease reading size", from: 0, presses: 2 },
])(
  "moves keyboard focus to the reader when $button reaches its limit",
  async ({ button, from, presses }) => {
    await using screen = await render(<Reader first={from} />);
    const action = screen.getByRole("button", { name: button, exact: true });
    (action.element() as HTMLElement).focus();
    for (let press = 1; press < presses; press++) {
      await userEvent.keyboard("{Enter}");
      await expect.element(action).toHaveFocus();
    }
    await userEvent.keyboard("{Enter}");
    await expect.element(action).toBeDisabled();
    await expect.element(screen.getByRole("region", { name: "book.epub" })).toHaveFocus();
  },
);

it("opens a contents entry inside a chapter and lists right-to-left titles right to left", async () => {
  await using screen = await render(
    <Reader
      rtl
      contents={[
        { index: 0, title: "פרק ראשון" },
        { index: 1, anchor: "part", title: "פרק שני" },
      ]}
    />,
  );
  await userEvent.click(screen.getByRole("combobox", { name: "Chapter" }));
  const option = screen.getByRole("option", { name: "פרק שני" });
  await expect.element(option.getByText("פרק שני")).toHaveAttribute("dir", "rtl");
  await userEvent.click(option);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Chapter 2 of 2");
  await expect.element(screen.getByTitle("book.epub: Last")).toBeVisible();
});

it("stops a chapter that takes too long to open", async () => {
  const workers: StalledWorker[] = [];
  class StalledWorker extends EventTarget {
    readonly requests: OfficeWorkerRequest[] = [];
    readonly terminate = vi.fn();
    constructor() {
      super();
      workers.push(this);
    }
    postMessage(request: OfficeWorkerRequest) {
      this.requests.push(request);
      if (request.type !== "open") return;
      const data: OfficeWorkerResult = {
        type: "epub",
        first: 0,
        rtl: false,
        chapters: [{ title: "Endless", linear: true }],
        contents: [],
      };
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
  using _worker = stubGlobal("Worker", StalledWorker);
  using _timers = fakeTimers();
  const src = URL.createObjectURL(new Blob(["book"]));
  try {
    await using screen = await render(<OfficeViewer src={src} name="book.epub" kind="epub" />);
    await vi.waitFor(() =>
      expect(workers.at(-1)?.requests.at(-1)).toEqual({ type: "epub-page", index: 0 }),
    );
    expect(workers.at(-1)?.terminate).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTime(30_000));
    await expect
      .element(screen.getByText("took too long to preview", { exact: false }))
      .toBeVisible();
    expect(workers.at(-1)?.terminate).toHaveBeenCalled();
  } finally {
    URL.revokeObjectURL(src);
  }
});
