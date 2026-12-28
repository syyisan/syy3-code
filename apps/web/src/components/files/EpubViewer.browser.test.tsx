import JSZip from "jszip";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page as browserPage, userEvent } from "vite-plus/test/browser";

import { inFrame } from "../../../test/inFrame";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import EpubViewer from "./EpubViewer";
import { openEpub } from "./epubPreview";
import { prepareEpubDocument } from "./epubDocument";
import { epubSource } from "./epubSource";
import { hasUnfinishedMark, setUnfinishedMark } from "./epubUnfinished";
import { readEpubFrameReport } from "./epubFrameProtocol";
import OfficeViewer from "./OfficeViewer";
import type { EpubPage, OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol";
import "~/index.css";

type Book = Extract<OfficeWorkerResult, { type: "epub" }>;

const inChapter = <T,>(read: () => T | Promise<T>, title = "book.epub: First") =>
  inFrame(title, read);
const chapterShows = (title?: string) =>
  vi.waitFor(async () =>
    expect(await inChapter(() => document.querySelector("[data-ready]") !== null, title)).toBe(
      true,
    ),
  );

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
          id: "book",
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

class StubWorker extends EventTarget {
  static workers: StubWorker[] = [];
  readonly requests: OfficeWorkerRequest[] = [];
  readonly terminate = vi.fn();
  constructor() {
    super();
    StubWorker.workers.push(this);
  }
  reply(data: OfficeWorkerResult) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
  postMessage(request: OfficeWorkerRequest) {
    this.requests.push(request);
    if (request.type === "open")
      this.reply({
        type: "epub",
        id: "book",
        first: 0,
        rtl: false,
        chapters: [
          { title: "Endless", linear: true },
          { title: "Short", linear: true },
        ],
        contents: [],
      });
    if (request.type === "epub-page" && request.index === 1)
      this.reply({ type: "epub-page", index: 1, result: { html: "<p>Short text</p>" } });
  }
}

it("gives up on a chapter that takes too long and still opens the others", async () => {
  StubWorker.workers = [];
  using _worker = stubGlobal("Worker", StubWorker);
  using _timers = fakeTimers();
  const src = URL.createObjectURL(new Blob(["book"]));
  using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  await using screen = await render(<OfficeViewer src={src} name="book.epub" kind="epub" />);
  await vi.waitFor(() =>
    expect(StubWorker.workers.at(-1)?.requests.at(-1)).toEqual({ type: "epub-page", index: 0 }),
  );
  const stuck = StubWorker.workers.at(-1)!;
  expect(stuck.terminate).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(30_000));
  await expect
    .element(screen.getByText("took too long to preview", { exact: false }))
    .toBeVisible();
  expect(stuck.terminate).toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Next chapter" }));
  await expect.element(screen.getByTitle("book.epub: Short")).toBeVisible();
  expect(StubWorker.workers.at(-1)).not.toBe(stuck);
});

it("keeps a reader failure inside the preview", async () => {
  StubWorker.workers = [];
  using _worker = stubGlobal("Worker", StubWorker);
  using _errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const src = URL.createObjectURL(new Blob(["book"]));
  using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  await using screen = await render(
    <>
      <p>The rest of the app</p>
      <OfficeViewer src={src} name="book.epub" kind="epub" />
    </>,
  );
  await vi.waitFor(() =>
    expect(StubWorker.workers.at(-1)?.requests.at(-1)).toEqual({ type: "epub-page", index: 0 }),
  );
  const broken = { html: "", styles: 1 } as unknown as EpubPage;
  await act(() =>
    StubWorker.workers.at(-1)!.reply({ type: "epub-page", index: 0, result: broken }),
  );
  await expect.element(screen.getByText("No preview for this file")).toBeVisible();
  await expect.element(screen.getByText("The rest of the app")).toBeVisible();
});

function silentWav() {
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
  return pcm;
}

it("highlights EPUB narration cues during playback and pauses on chapter change", async () => {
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
    .file("audio.wav", silentWav())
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
    inChapter(
      () => document.querySelector(".t3-epub-narration-active")?.id,
      "read-along.epub: Chapter 1",
    );
  await read.click();
  await vi.waitFor(async () => expect(await activePhrase()).toBe("first"));
  player.currentTime = 4.1;
  await vi.waitFor(async () => expect(await activePhrase()).toBe("second"));
  await screen.getByRole("button", { name: "Next chapter" }).click();
  await vi.waitFor(() => expect(player.paused).toBe(true));
});

it("says when narration cannot play and lets the reader try again", async () => {
  await using screen = await render(
    <EpubViewer
      name="book.epub"
      book={{
        type: "epub",
        id: "book",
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

function Chapter(props: { readonly result: EpubPage; readonly contents?: Book["contents"] }) {
  return (
    <div className="flex h-[400px] w-[400px]">
      <EpubViewer
        name="book.epub"
        book={{
          type: "epub",
          id: "book",
          first: 0,
          rtl: false,
          chapters: [{ title: "First", linear: true }],
          contents: props.contents ?? [],
        }}
        response={{ type: "epub-page", index: 0, result: props.result }}
        sizeBytes={undefined}
        loadPage={() => {}}
      />
    </div>
  );
}

it("follows contents entries when elements are named after members of the document", async () => {
  await using screen = await render(
    <Chapter
      contents={[
        { index: 0, title: "Start" },
        { index: 0, anchor: "part", title: "Part" },
      ]}
      result={{
        html:
          '<img name="getElementById"><img name="body"><img name="querySelectorAll"><img name="defaultView">' +
          '<img name="documentElement"><img name="addEventListener"><div style="height:2000px"></div>' +
          '<form id="part"><input name="scrollIntoView">Part</form><p data-ready>End</p>',
      }}
    />,
  );
  await chapterShows();
  await userEvent.click(screen.getByRole("combobox", { name: "Chapter" }));
  await userEvent.click(screen.getByRole("option", { name: "Part" }));
  await vi.waitFor(async () => expect(await inChapter(() => window.scrollY)).toBeGreaterThan(500));
});

it("runs nothing from the chapter and loads nothing from outside, whatever the sanitizer missed", async () => {
  await using _screen = await render(
    <Chapter
      result={{
        html:
          `<p data-ready>Text</p><script>document.title = "ran"</script>` +
          `<img src="x" onerror="document.title = 'ran'"><a href="javascript:document.title='ran'">Run</a>`,
      }}
    />,
  );
  await chapterShows();
  await inChapter(() => {
    const blocked: string[] = [];
    Reflect.set(window, "blocked", blocked);
    document.addEventListener("securitypolicyviolation", (event) => blocked.push(event.blockedURI));
    const style = document.createElement("style");
    style.textContent = `body { background-image: image-set("https://example.test/set.png" 1x) }
      p { background-image: u\\72l(https://example.test/escaped.png) }`;
    document.head.append(style);
    const script = document.createElement("script");
    script.textContent = "document.title = 'ran'";
    document.head.append(script);
    const image = document.createElement("div");
    image.innerHTML = `<img src="data:image/png,x" onerror="document.title = 'ran'">`;
    document.body.append(image);
    window.location.href = "javascript:document.title='ran'";
    void fetch("https://example.test/fetched").catch(() => {});
  });
  await vi.waitFor(async () =>
    expect(await inChapter(() => Reflect.get(window, "blocked") as string[])).toEqual(
      expect.arrayContaining([
        "https://example.test/set.png",
        "https://example.test/escaped.png",
        "https://example.test/fetched",
        "inline",
      ]),
    ),
  );
  const seen = await inChapter(() => {
    let app = "hidden";
    try {
      app = String(window.parent.document.title);
    } catch {}
    return { title: document.title, origin: window.origin, app };
  });
  expect(seen).toEqual({ title: "", origin: "null", app: "hidden" });
});

it("handles links itself and never lets the frame leave the chapter", async () => {
  const open = vi.fn();
  using _open = stubGlobal("open", open);
  await using screen = await render(
    <Chapter
      result={{
        html:
          '<p><a href="#" data-epub-index="0" data-epub-anchor="end">Inside</a></p>' +
          '<p><a href="#" title="https://bank.example/" data-epub-external="https://example.test/real"><b title="Bank">Outside</b></a></p>' +
          '<p><a href="#" data-epub-external="javascript:alert(1)">Script</a></p>' +
          '<svg width="100" height="100" viewBox="0 0 100 100"><defs><g id="copy"><a href="#" data-epub-external="https://example.test/svg"><rect width="100" height="100"/></a></g></defs><use href="#copy"/></svg>' +
          '<div style="height:2000px"></div><p id="end" data-ready>End</p>',
      }}
    />,
  );
  await chapterShows();
  await inChapter(() => {
    const prevented: boolean[] = [];
    Reflect.set(window, "prevented", prevented);
    document.addEventListener("click", (event) => prevented.push(event.defaultPrevented));
  });
  const chapter = browserPage.frameLocator(screen.getByTitle("book.epub: First"));
  await chapter.getByText("Script").click();
  await chapter.getByText("Outside").click();
  await vi.waitFor(() =>
    expect(open.mock.calls).toEqual([
      ["https://example.test/real", "_blank", "noopener,noreferrer"],
    ]),
  );
  const labels = await inChapter(() => ({
    link: document.querySelector("a[title]")?.getAttribute("title"),
    inner: document.querySelector("b")?.hasAttribute("title"),
    svg: document.querySelector("svg a > title")?.textContent,
  }));
  expect(labels).toEqual({
    link: "https://example.test/real\nhttps://bank.example/",
    inner: false,
    svg: "https://example.test/svg",
  });
  const copy = await inChapter(() => {
    const { left, top } = document.querySelector("use")!.getBoundingClientRect();
    return { left, top };
  });
  await chapter.getByText("Inside").click();
  await vi.waitFor(async () => expect(await inChapter(() => window.scrollY)).toBeGreaterThan(500));
  await inChapter(() => window.scrollTo(0, 0));
  const box = screen.container.querySelector("iframe")!.getBoundingClientRect();
  for (const type of ["mousePressed", "mouseReleased"] as const)
    await cdp().send("Input.dispatchMouseEvent", {
      type,
      x: box.left + copy.left + 50,
      y: box.top + copy.top + 50,
      button: "left",
      clickCount: 1,
    });
  await vi.waitFor(async () =>
    expect(await inChapter(() => Reflect.get(window, "prevented") as boolean[])).toEqual([
      true,
      true,
      true,
      true,
    ]),
  );
  expect(await inChapter(() => window.location.href)).toBe("about:srcdoc");
});

it("takes a port only from its own page, and only reports it knows", async () => {
  await using screen = await render(<Reader />);
  await vi.waitFor(async () =>
    expect(await inChapter(() => document.body.textContent)).toBe("Chapter 1"),
  );
  const key = /nonce-([^']+)/.exec(screen.container.querySelector("iframe")!.srcdoc)![1]!;
  // The app's listener came first, so once this one hears the last message all were handled.
  const handled = Promise.withResolvers<void>();
  const last = ({ data }: MessageEvent) => {
    if (data === "last") handled.resolve();
  };
  window.addEventListener("message", last);
  const forged = new MessageChannel();
  const heard = vi.fn();
  forged.port1.addEventListener("message", heard);
  forged.port1.start();
  // The right key from the wrong window, then the right window with the wrong key.
  window.postMessage({ epubFrameReady: key }, "*", [forged.port2]);
  await inChapter(() => {
    const { port1, port2 } = new MessageChannel();
    port1.postMessage({ type: "go", index: 1 });
    window.parent.postMessage({ epubFrameReady: "guess" }, "*", [port2]);
    window.parent.postMessage("last", "*");
  });
  await handled.promise;
  window.removeEventListener("message", last);
  expect(heard).not.toHaveBeenCalled();
  await expect.element(screen.getByRole("status")).toHaveTextContent("Chapter 1 of 2");
  for (const report of [
    { type: "go", index: "1" },
    { type: "run" },
    { type: "link", url: 1 },
    null,
  ])
    expect(readEpubFrameReport(report)).toBeUndefined();
});

// As if the chapter kept its process busy: its script no longer gets a word out.
const silence = (title?: string) =>
  inChapter(() => {
    MessagePort.prototype.postMessage = () => {};
  }, title);
const settled = (book: string) =>
  vi.waitFor(() => expect(hasUnfinishedMark(book)).toBe(false), { timeout: 10_000 });

it("removes a frame that never finishes and leaves the book closed until the reader opens it", async () => {
  using _timers = fakeTimers();
  const chapter = <Chapter result={{ html: "<p data-ready>Text</p>" }} />;
  {
    await using screen = await render(chapter);
    await chapterShows();
    expect(hasUnfinishedMark("book")).toBe(true);
    await silence();
    await act(() => vi.advanceTimersByTime(5_000));
    expect(screen.container.querySelector("iframe")).not.toBeNull();
    await act(() => vi.advanceTimersByTime(8_000));
    await expect.element(screen.getByText("This book can’t be displayed")).toBeVisible();
    expect(screen.container.querySelector("iframe")).toBeNull();
  }
  expect(hasUnfinishedMark("book")).toBe(true);
  await using screen = await render(chapter);
  await expect.element(screen.getByText("This book can’t be displayed")).toBeVisible();
  expect(screen.container.querySelector("iframe")).toBeNull();
  await screen.getByRole("button", { name: "Open it again" }).click();
  await chapterShows();
  await settled("book");
});

const named = (id: string) => (
  <div className="h-[300px]">
    <EpubViewer
      name={`${id}.epub`}
      book={{
        type: "epub",
        id,
        first: 0,
        rtl: false,
        chapters: [{ title: "First", linear: true }],
        contents: [],
      }}
      response={{ type: "epub-page", index: 0, result: { html: `<p data-ready>${id}</p>` } }}
      sizeBytes={undefined}
      loadPage={() => {}}
    />
  </div>
);
const titles = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("iframe"), (frame) => frame.title);

it("blames only the book still being drawn when a shared process stops answering", async () => {
  using _timers = fakeTimers();
  await using screen = await render(<>{named("good")}</>);
  await chapterShows("good.epub: First");
  await settled("good");
  await screen.rerender(
    <>
      {named("good")}
      {named("bad")}
    </>,
  );
  await chapterShows("bad.epub: First");
  await silence("good.epub: First");
  await silence("bad.epub: First");
  await act(() => vi.advanceTimersByTime(12_000));
  expect(titles(screen.container)).toEqual(["good.epub: First"]);
  expect([hasUnfinishedMark("good"), hasUnfinishedMark("bad")]).toEqual([false, true]);
  // Its process never came back, so it goes as well, but without blame.
  await act(() => vi.advanceTimersByTime(12_000));
  expect(titles(screen.container)).toEqual([]);
  expect(hasUnfinishedMark("good")).toBe(false);
  setUnfinishedMark("bad", false);
});

it("marks no book when it cannot tell which one hung", async () => {
  using _timers = fakeTimers();
  {
    await using screen = await render(<>{[named("one"), named("two")]}</>);
    for (const book of ["one", "two"]) {
      await chapterShows(`${book}.epub: First`);
      await silence(`${book}.epub: First`);
    }
    await act(() => vi.advanceTimersByTime(13_000));
    expect(titles(screen.container)).toEqual([]);
    expect([hasUnfinishedMark("one"), hasUnfinishedMark("two")]).toEqual([false, false]);
  }
  {
    // Hung only later, as when the pointer reaches something.
    await using screen = await render(<>{named("one")}</>);
    await chapterShows("one.epub: First");
    await settled("one");
    await silence("one.epub: First");
    await act(() => vi.advanceTimersByTime(13_000));
    expect(titles(screen.container)).toEqual([]);
    expect(hasUnfinishedMark("one")).toBe(false);
  }
  // An HTML preview runs its own scripts in the same process.
  await using screen = await render(
    <>
      {named("one")}
      <iframe title="page" sandbox="allow-scripts" srcDoc="<p>Page</p>" />
    </>,
  );
  await chapterShows("one.epub: First");
  await silence("one.epub: First");
  await act(() => vi.advanceTimersByTime(13_000));
  expect(titles(screen.container)).toEqual(["page"]);
  expect(hasUnfinishedMark("one")).toBe(false);
});

it("opens a book that is being drawn in another place or window", async () => {
  await using _first = await render(<>{named("twice")}</>);
  await chapterShows("twice.epub: First");
  expect(hasUnfinishedMark("twice")).toBe(true);
  await using second = await render(<>{named("twice")}</>);
  await vi.waitFor(() => expect(titles(second.container)).toEqual(["twice.epub: First"]));

  using _timers = fakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const key = "t3code:epub-unfinished:v2";
  const mark = (at: number) =>
    localStorage.setItem(key, JSON.stringify([{ book: "other", owner: "another window", at }]));
  mark(1_800_000_000_000 - 1_000);
  await using fresh = await render(<>{named("other")}</>);
  await vi.waitFor(() => expect(titles(fresh.container)).toEqual(["other.epub: First"]));
  await fresh.unmount();
  mark(1_800_000_000_000 - 60_000);
  await using stale = await render(<>{named("other")}</>);
  await expect.element(stale.getByText("This book can’t be displayed")).toBeVisible();
  localStorage.removeItem(key);
});

it("shows the new text when the file changes under an open chapter", async () => {
  await using screen = await render(<Chapter result={{ html: "<p data-ready>Old</p>" }} />);
  await chapterShows();
  await screen.rerender(<Chapter result={{ html: "<p data-ready>New</p>" }} />);
  await vi.waitFor(async () =>
    expect(await inChapter(() => document.body.textContent)).toBe("New"),
  );
});

it("opens another chapter of a book that stopped, and does not blame a book the reader left", async () => {
  setUnfinishedMark("book", true);
  await using screen = await render(<Reader />);
  await expect.element(screen.getByText("This book can’t be displayed")).toBeVisible();
  await screen.getByRole("button", { name: "Next chapter" }).click();
  await expect.element(screen.getByTitle("book.epub: Last")).toBeVisible();
  await vi.waitFor(async () =>
    expect(await inChapter(() => document.body.textContent, "book.epub: Last")).toBe("Chapter 2"),
  );
  await screen.unmount();
  expect(hasUnfinishedMark("book")).toBe(false);
});

it("removes a frame that shows anything but the book", async () => {
  using _timers = fakeTimers();
  await using screen = await render(<Chapter result={{ html: "<p data-ready>Text</p>" }} />);
  await chapterShows();
  await inChapter(() => {
    window.location.href = "about:blank";
  });
  await vi.waitFor(async () => expect(await inChapter(() => document.body.textContent)).toBe(""));
  await act(() => vi.advanceTimersByTime(1_000));
  await expect.element(screen.getByText("This book can’t be displayed")).toBeVisible();
  expect(hasUnfinishedMark("book")).toBe(true);
  setUnfinishedMark("book", false);
});

it("plays one thing at a time and stops when its panel is no longer shown", async () => {
  const file = new Blob([silentWav()], { type: "audio/wav" });
  const src = URL.createObjectURL(file);
  using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const panel = (shown: boolean) => (
    <div inert={!shown} className={shown ? "contents" : "invisible absolute inset-0"}>
      <Chapter
        result={{
          html: `<p id="first" data-ready>First</p><audio id="a" muted controls src="${src}"></audio><audio id="b" muted controls src="${src}"></audio>`,
          narration: [{ src, begin: 0, anchor: "first" }],
          files: new Map([[src, file]]),
        }}
      />
    </div>
  );
  await using screen = await render(panel(true));
  await chapterShows();
  const narration = screen.container.querySelector("audio")!;
  narration.muted = true;
  const playing = async () => [
    ...(await inChapter(() => Array.from(document.querySelectorAll("audio"), (a) => !a.paused))),
    !narration.paused,
  ];
  const plays = (expected: readonly boolean[]) =>
    vi.waitFor(async () => expect(await playing()).toEqual(expected));
  const playFirst = () => inChapter(() => document.querySelector<HTMLAudioElement>("#a")!.play());

  await screen.getByRole("button", { name: "Read aloud" }).click();
  await plays([false, false, true]);
  await playFirst();
  await plays([true, false, false]);
  await inChapter(() => document.querySelector<HTMLAudioElement>("#b")!.play());
  await plays([false, true, false]);
  await screen.getByRole("button", { name: "Read aloud" }).click();
  await plays([false, false, true]);

  await screen.rerender(panel(false));
  await plays([false, false, false]);
  await screen.rerender(panel(true));
  await expect.element(screen.getByRole("button", { name: "Read aloud" })).toBeVisible();
  await playFirst();
  await screen.rerender(panel(false));
  await plays([false, false, false]);
});

it("shows the chapter's images from its own files", async () => {
  const image = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>'], {
    type: "image/svg+xml",
  });
  const src = URL.createObjectURL(image);
  using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  await using _screen = await render(
    <Chapter
      result={{ html: `<img src="${src}#view" data-ready>`, files: new Map([[src, image]]) }}
    />,
  );
  await vi.waitFor(async () =>
    expect(await inChapter(() => document.querySelector("img")?.naturalWidth)).toBe(8),
  );
});

async function parsedChapter(body: string) {
  const archive = new JSZip()
    .file(
      "META-INF/container.xml",
      '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
    )
    .file(
      "book.opf",
      '<package><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>',
    )
    .file("a.xhtml", `<html><body>${body}</body></html>`);
  const page = await (await openEpub(archive)).page(0);
  return new DOMParser().parseFromString(epubSource(page, false), "text/html");
}

it.each([
  "<p><b><p>One</p><p>Two</p></b></p>",
  "<ul><li>One<li>Two</li></li></ul>",
  "<dl><dd><i><dt>Term</dt></i></dd></dl>",
  "<h1><em><h2>Part</h2></em></h1>",
  "<table><tbody><tr><td>1</td></tr><p>Between</p></tbody></table>",
  "<div><td>Cell</td><caption>Label</caption></div>",
  "<p><table><tbody><tr><td><p>Cell</p></td></tr></tbody></table></p>",
  '<a href="b"><u><a href="c">Inner</a></u></a>',
  "<select><b><option>One</option></b></select>",
  "<textarea><b>Text</b></textarea>",
  "<ruby><p><rt>Reading</rt></p></ruby>",
])("shows %s with the nesting its book gives it", async (body) => {
  const doc = await parsedChapter(body);
  prepareEpubDocument(doc);
  const outline = (element: Element): string =>
    `${element.localName}(${Array.from(element.children, outline).join()})${element.textContent}`;
  const authored = new DOMParser().parseFromString(
    `<body xmlns="http://www.w3.org/1999/xhtml">${body}</body>`,
    "application/xhtml+xml",
  );
  expect(outline(doc.body)).toBe(outline(authored.documentElement));
});

it("does not multiply formatting around nested paragraphs", async () => {
  const doc = await parsedChapter(
    `<p>${Array.from({ length: 80 }, (_, i) => `<b class="c${i}">`).join("")}${"<p>t</p>".repeat(4_000)}${"</b>".repeat(80)}</p>`,
  );
  expect(doc.body.querySelectorAll("*")).toHaveLength(4_081);
});
