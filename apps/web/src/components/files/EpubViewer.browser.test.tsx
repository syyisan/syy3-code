import JSZip from "jszip";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page as browserPage, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { AttachmentFilePreview } from "./AttachmentFilePreview";
import EpubViewer from "./EpubViewer";
import { openEpub } from "./epubPreview";
import { epubSource, prepareEpubDocument } from "./epubSource";
import OfficeViewer from "./OfficeViewer";
import type { EpubPage, OfficeWorkerRequest, OfficeWorkerResult } from "./officePreviewProtocol";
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

function Chapter(props: { readonly result: EpubPage; readonly contents?: Book["contents"] }) {
  return (
    <div className="flex h-[400px] w-[400px]">
      <EpubViewer
        name="book.epub"
        book={{
          type: "epub",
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

async function chapterDocument(container: HTMLElement) {
  const frame = await vi.waitFor(() => {
    const element = container.querySelector("iframe");
    expect(element?.contentDocument?.querySelector("[data-ready]")).toBeTruthy();
    return element!;
  });
  return { frame, doc: frame.contentDocument! };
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
  const { frame } = await chapterDocument(screen.container);
  await userEvent.click(screen.getByRole("combobox", { name: "Chapter" }));
  await userEvent.click(screen.getByRole("option", { name: "Part" }));
  await vi.waitFor(() => expect(frame.contentWindow!.scrollY).toBeGreaterThan(500));
});

it("blocks addresses in the chapter's styles that the sanitizer did not remove", async () => {
  await using screen = await render(<Chapter result={{ html: "<p data-ready>Text</p>" }} />);
  const { doc } = await chapterDocument(screen.container);
  const policy = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
  expect(policy?.getAttribute("content")).toBe(
    "default-src 'none'; img-src blob:; font-src data:; media-src blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  );
  const blocked: string[] = [];
  doc.addEventListener("securitypolicyviolation", (event) => blocked.push(event.blockedURI));
  const style = doc.createElement("style");
  style.textContent = `body { background-image: image-set("https://example.test/set.png" 1x) }
    p { background-image: u\\72l(https://example.test/escaped.png) }`;
  doc.head.append(style);
  await vi.waitFor(() =>
    expect(blocked.toSorted()).toEqual([
      "https://example.test/escaped.png",
      "https://example.test/set.png",
    ]),
  );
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
          '<svg width="100" height="100" viewBox="0 0 100 100"><defs><g id="copy"><a href="#" data-epub-external="https://example.test/svg"><rect width="100" height="100"/></a></g></defs><use href="#copy"/></svg>' +
          '<div style="height:2000px"></div><p id="end" data-ready>End</p>',
      }}
    />,
  );
  const { frame, doc } = await chapterDocument(screen.container);
  const prevented: boolean[] = [];
  doc.addEventListener("click", (event) => prevented.push(event.defaultPrevented));
  const chapter = browserPage.frameLocator(screen.getByTitle("book.epub: First"));
  const outside = chapter.getByText("Outside");
  await outside.click();
  expect(open).toHaveBeenCalledWith("https://example.test/real", "_blank", "noopener,noreferrer");
  expect(doc.querySelector("a[data-epub-external]")?.getAttribute("title")).toBe(
    "https://example.test/real\nhttps://bank.example/",
  );
  expect(doc.querySelector("b")?.hasAttribute("title")).toBe(false);
  expect(doc.querySelector("svg a > title")?.textContent).toBe("https://example.test/svg");
  const { left, top } = doc.querySelector("use")!.getBoundingClientRect();
  await browserPage.frameLocator(screen.getByTitle("book.epub: First")).getByText("Inside").click();
  await vi.waitFor(() => expect(frame.contentWindow!.scrollY).toBeGreaterThan(500));
  frame.contentWindow!.scrollTo(0, 0);
  const box = frame.getBoundingClientRect();
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: box.left + left + 50,
    y: box.top + top + 50,
    button: "left",
    clickCount: 1,
  });
  await cdp().send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: box.left + left + 50,
    y: box.top + top + 50,
    button: "left",
    clickCount: 1,
  });
  await vi.waitFor(() => expect(prevented).toEqual([true, true, true]));
  expect(frame.contentDocument).toBe(doc);
  expect(frame.contentWindow!.location.href).toBe("about:srcdoc");
});

it("plays one thing at a time and stops when its panel is no longer shown", async () => {
  const src = URL.createObjectURL(new Blob([silentWav()], { type: "audio/wav" }));
  using _src = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const panel = (shown: boolean) => (
    <div inert={!shown} className={shown ? "contents" : "invisible absolute inset-0"}>
      <Chapter
        result={{
          html: `<p id="first" data-ready>First</p><audio id="a" muted controls src="${src}"></audio><audio id="b" muted controls src="${src}"></audio>`,
          narration: [{ src, begin: 0, anchor: "first" }],
        }}
      />
    </div>
  );
  await using screen = await render(panel(true));
  const { doc } = await chapterDocument(screen.container);
  const [first, second] = doc.querySelectorAll("audio");
  const narration = screen.container.querySelector("audio")!;
  narration.muted = true;
  const playing = () => [first!, second!, narration].map((player) => !player.paused);

  await screen.getByRole("button", { name: "Read aloud" }).click();
  await vi.waitFor(() => expect(playing()).toEqual([false, false, true]));
  await first!.play();
  await vi.waitFor(() => expect(playing()).toEqual([true, false, false]));
  await second!.play();
  await vi.waitFor(() => expect(playing()).toEqual([false, true, false]));
  await screen.getByRole("button", { name: "Read aloud" }).click();
  await vi.waitFor(() => expect(playing()).toEqual([false, false, true]));

  await screen.rerender(panel(false));
  await vi.waitFor(() => expect(playing()).toEqual([false, false, false]));
  await screen.rerender(panel(true));
  await expect.element(screen.getByRole("button", { name: "Read aloud" })).toBeVisible();
  await first!.play();
  await screen.rerender(panel(false));
  await vi.waitFor(() => expect(playing()).toEqual([false, false, false]));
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
