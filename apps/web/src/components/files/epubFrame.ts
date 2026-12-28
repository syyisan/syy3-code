/**
 * Runs inside a book's frame, as the only script its policy allows. `vp run html-render:generate`
 * bundles it into `epubFrame.generated.ts`.
 */
import {
  documentMember,
  elementById,
  elementsMatching,
  pauseBookMedia,
  prepareEpubDocument,
  scrollToElement,
} from "./epubDocument";
import type { EpubFrameCommand, EpubFrameReport } from "./epubFrameProtocol";
import { safeId } from "./epubIds";

const { port1: port, port2: offered } = new MessageChannel();
const key = (document.currentScript as HTMLScriptElement).nonce;
const post = (report: EpubFrameReport) => port.postMessage(report);
let marked: Element | null = null;

function open({ html, files, zoom, anchor }: Extract<EpubFrameCommand, { type: "open" }>) {
  const urls = new Map<string, string>();
  const readable = html.replace(/blob:[^"'()\\\s<>&;,#]+/g, (address) => {
    const file = files.get(address);
    if (!file) return address;
    const url = urls.get(address) ?? URL.createObjectURL(file);
    urls.set(address, url);
    return url;
  });
  // Nothing in a document parsed this way ever runs, even once it is moved here.
  const chapter = new DOMParser().parseFromString(readable, "text/html");
  const root = documentMember(chapter, "documentElement");
  Document.prototype.adoptNode.call(document, root);
  Node.prototype.replaceChild.call(document, root, documentMember(document, "documentElement"));
  prepareEpubDocument(document);
  if (zoom !== undefined) resize(zoom);
  go(anchor);
}

function resize(zoom: number) {
  documentMember(document, "documentElement").style.setProperty("zoom", String(zoom), "important");
}

function go(anchor: string | undefined) {
  if (!anchor) return window.scrollTo(0, 0);
  const target =
    elementById(document, safeId(anchor)) ??
    Array.from(elementsMatching(document, "a[name]")).find(
      (link) => link.getAttribute("name") === anchor,
    );
  if (target) scrollToElement(target);
}

function mark(anchor: string | undefined) {
  const target = anchor ? elementById(document, safeId(anchor)) : null;
  if (target === marked) return;
  marked?.classList.remove("t3-epub-narration-active");
  marked = target;
  if (!target) return;
  target.classList.add("t3-epub-narration-active");
  const rect = target.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom > window.innerHeight)
    scrollToElement(target, { block: "nearest", inline: "nearest" });
}

port.addEventListener("message", ({ data: command }: MessageEvent<EpubFrameCommand>) => {
  if (command.type === "open") open(command);
  else if (command.type === "zoom") resize(command.zoom);
  else if (command.type === "go") go(command.anchor);
  else if (command.type === "mark") mark(command.anchor);
  else if (command.type === "pause") pauseBookMedia(document);
  else post({ type: "pong" });
});

// Media events do not bubble. A playing file reports its time several times a second.
document.addEventListener(
  "play",
  ({ target }) => {
    pauseBookMedia(document, target);
    post({ type: "playing", started: true });
  },
  true,
);
document.addEventListener("timeupdate", () => post({ type: "playing", started: false }), true);
document.addEventListener(
  "click",
  (click) => {
    const target = click.target as Node | null;
    if (target?.nodeType !== Node.ELEMENT_NODE) return;
    const link = Element.prototype.closest.call(target, "a[href]");
    if (!link) {
      // A link in a copy drawn by `use` stays hidden behind it, and would navigate the frame.
      if ((target as Element).localName === "use") click.preventDefault();
      return;
    }
    click.preventDefault();
    if (!click.isTrusted) return;
    const url = link.getAttribute("data-epub-external");
    if (url !== null) {
      // Safari does not always move the focus here on a tap, and the app looks at it.
      window.focus();
      return post({ type: "link", url });
    }
    const index = link.getAttribute("data-epub-index");
    if (index === null) return;
    const anchor = link.getAttribute("data-epub-anchor");
    post({ type: "go", index: Number(index), ...(anchor ? { anchor } : {}) });
  },
  true,
);

port.start();
window.parent.postMessage({ epubFrameReady: key }, "*", [offered]);
