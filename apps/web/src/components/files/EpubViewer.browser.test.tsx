import JSZip from "jszip";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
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

it("highlights EPUB narration cues during playback and pauses on chapter change", async () => {
  const sampleRate = 8_000;
  const pcm = new Uint8Array(44 + sampleRate * 2 * 8);
  const header = new DataView(pcm.buffer);
  const encoder = new TextEncoder();
  pcm.set(encoder.encode("RIFF"), 0);
  pcm.set(encoder.encode("WAVEfmt "), 8);
  pcm.set(encoder.encode("data"), 36);
  header.setUint32(4, pcm.length - 8, true);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(40, pcm.length - 44, true);
  const file = await new JSZip()
    .file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    )
    .file(
      "book.opf",
      `<package><manifest>
      <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml" media-overlay="read"/>
      <item id="end" href="end.xhtml" media-type="application/xhtml+xml"/>
      <item id="read" href="read.smil" media-type="application/smil+xml"/>
    </manifest><spine><itemref idref="chapter"/><itemref idref="end"/></spine></package>`,
    )
    .file(
      "chapter.xhtml",
      '<html><body><p id="first">First phrase</p><p id="second">Second phrase</p></body></html>',
    )
    .file("end.xhtml", "<html><body><p>End</p></body></html>")
    .file(
      "read.smil",
      `<smil xmlns="http://www.w3.org/ns/SMIL"><body>
      <par><text src="chapter.xhtml#first"/><audio src="audio.wav" clipEnd="4s"/></par>
      <par><text src="chapter.xhtml#second"/><audio src="audio.wav" clipBegin="4s" clipEnd="8s"/></par>
    </body></smil>`,
    )
    .file("audio.wav", pcm)
    .generateAsync({ type: "blob" });
  await using screen = await render(
    <div className="flex h-[480px] w-[360px]">
      <AttachmentFilePreview
        name="read-along.epub"
        mimeType="application/epub+zip"
        sizeBytes={file.size}
        file={file}
      />
    </div>,
  );
  const read = screen.getByRole("button", { name: "Read aloud" });
  await expect.element(read).toBeVisible();
  const player = screen.container.querySelector("audio")!;
  player.muted = true;
  const activePhrase = () =>
    screen.container
      .querySelector("iframe")
      ?.contentDocument?.querySelector(".t3-epub-narration-active")?.id;
  await read.click();
  await vi.waitFor(() => expect(activePhrase()).toBe("first"));
  player.currentTime = 4.1;
  await vi.waitFor(() => expect(activePhrase()).toBe("second"));
  await screen.getByRole("button", { name: "Next chapter" }).click();
  await vi.waitFor(() => expect(player.paused).toBe(true));
});

it("says when narration cannot play and lets the reader try again", async () => {
  await using screen = await render(
    <EpubViewer
      name="book.epub"
      book={{
        type: "epub",
        first: 0,
        rtl: false,
        chapters: [{ title: "First", linear: true }],
        contents: [],
      }}
      response={{
        type: "epub-page",
        index: 0,
        result: {
          html: '<p id="first">First phrase</p>',
          narration: [{ src: "data:audio/wav;base64,AAAA", begin: 0, anchor: "first" }],
        },
      }}
      sizeBytes={undefined}
      loadPage={() => {}}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Read aloud" }));
  await expect.element(screen.getByText("Could not play narration.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Read aloud" })).toBeEnabled();
});
