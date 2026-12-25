import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MinusIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { observeResize } from "~/lib/observeResize";
import { externalUrl } from "./office/links";
import { useTheme } from "~/hooks/useTheme";
import { randomUUID } from "~/lib/utils";
import { FileSurfaceAction, FileSurfaceLoading } from "./fileSurfaceChrome";
import type { EpubLocation, EpubPage, OfficeWorkerResult } from "./officePreviewProtocol";
import { epubShell, epubSource } from "./epubSource";
import {
  type EpubFrameCommand,
  type EpubFrameReport,
  isEpubFrameReady,
  readEpubFrameReport,
} from "./epubFrameProtocol";
import { EpubNarration } from "./EpubNarration";
import { isShown } from "./epubDocument";
import { isHeldBack, watchEpubFrame } from "./epubFrameWatch";
import { hasRightToLeftLetter, textDirection } from "~/textDirection";
import { previewFailureText } from "./previewFailureMessages";

type Book = Extract<OfficeWorkerResult, { type: "epub" }>;
type PageResponse = Extract<OfficeWorkerResult, { type: "epub-page" }>;

function ReadingFrame(props: {
  readonly bookId: string;
  readonly page: EpubPage;
  readonly name: string;
  readonly location: EpubLocation;
  readonly zoom: number;
  readonly dark: boolean;
  readonly navigate: (location: EpubLocation) => void;
  readonly onStalled: () => void;
}) {
  const { bookId, location } = props;
  const container = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const narration = useRef<HTMLDivElement>(null);
  const [key] = useState(randomUUID);
  const [srcDoc] = useState(() => epubShell(key, props.dark));
  // Built while rendering, so a page it cannot build ends in the error boundary.
  const html = epubSource(props.page, props.dark);
  /** Pages that loaded in the frame, and how many of them were ours. */
  const loads = useRef(0);
  const openings = useRef(0);
  const port = useRef<MessagePort | null>(null);
  const watch = useRef<ReturnType<typeof watchEpubFrame> | null>(null);
  const fixed = props.page.fixed;
  const [size, setSize] = useState({ width: 0, height: 0 });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fit the authored viewport to its container as the preview resizes.
  useEffect(() => {
    const element = container.current;
    if (!element || !fixed) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    return observeResize(element, measure);
  }, [fixed]);
  const scale = fixed
    ? Math.min(size.width / fixed.width, size.height / fixed.height) * props.zoom
    : 1;
  const send = (command: EpubFrameCommand) => port.current?.postMessage(command);
  const stall = useEffectEvent(props.onStalled);
  const ping = useEffectEvent(() => {
    if (loads.current > openings.current) watch.current?.strayed();
    else send({ type: "ping" });
  });
  const resize = useEffectEvent((zoom: number) => send({ type: "zoom", zoom }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Change the sandboxed document's reading size without reloading or losing position.
  useEffect(() => {
    if (!fixed) resize(props.zoom);
  }, [fixed, props.zoom]);
  const go = useEffectEvent((anchor: string | undefined) => send({ type: "go", anchor }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A link or a table-of-contents entry can lead within the current document.
  useEffect(() => go(location.anchor), [location]);
  const open = useEffectEvent((chapter: string) => {
    // Until the frame offers its port, connecting to it opens the chapter.
    if (!port.current) return;
    watch.current?.opening();
    send({
      type: "open",
      html: chapter,
      files: props.page.files ?? new Map(),
      zoom: fixed ? undefined : props.zoom,
      anchor: location.anchor,
    });
    send({ type: "ping" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Hands the sandboxed frame the chapter again when the file changed under it.
  useEffect(() => open(html), [html]);
  const connected = useEffectEvent(() => open(html));
  const onReport = useEffectEvent((element: HTMLIFrameElement, report: EpubFrameReport) => {
    if (report.type === "pong") {
      watch.current?.answer();
    } else if (report.type === "playing") {
      if (!isShown(element)) send({ type: "pause" });
      else if (report.started) narration.current?.querySelector("audio")?.pause();
    } else if (report.type === "go") {
      const { index, anchor } = report;
      props.navigate({ index, ...(anchor ? { anchor } : {}) });
    } else {
      const { ownerDocument } = element;
      const view = ownerDocument.defaultView ?? window;
      // Safari may leave the focus on the page when a link in a frame is tapped.
      const focused = ownerDocument.activeElement;
      if (focused !== element && focused !== ownerDocument.body) return;
      if (view.navigator.userActivation?.isActive === false) return;
      const url = externalUrl(report.url);
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    }
  });
  // Attach at commit, before the frame's script can say it is ready.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Connects to the frame's own script and watches its process, which a hostile book can hang.
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    // A frame in a thread pop-out posts to the pop-out's window.
    const view = element.ownerDocument.defaultView ?? window;
    watch.current = watchEpubFrame({
      book: bookId,
      element,
      ping: () => ping(),
      stop: () => stall(),
    });
    const connect = (event: MessageEvent) => {
      if (event.source === null || event.source !== element.contentWindow) return;
      const [offered] = event.ports;
      if (!offered || !isEpubFrameReady(event.data, key)) return;
      // Only the page that said it is ours holds the other end; one that replaces it gets nothing.
      port.current?.close();
      port.current = offered;
      openings.current++;
      offered.addEventListener("message", ({ data }) => {
        const report = readEpubFrameReport(data);
        if (report && port.current === offered) onReport(element, report);
      });
      offered.start();
      connected();
    };
    view.addEventListener("message", connect);
    return () => {
      view.removeEventListener("message", connect);
      watch.current?.leave();
      watch.current = null;
      port.current?.close();
      port.current = null;
    };
  }, [bookId, key]);
  return (
    <>
      {props.page.narration?.length ? (
        <div ref={narration} className="contents">
          <EpubNarration
            cues={props.page.narration}
            mark={(anchor) => send({ type: "mark", anchor })}
            pauseBook={() => send({ type: "pause" })}
          />
        </div>
      ) : null}
      <div ref={container} className="min-h-0 flex-1 overflow-auto scrollbar-gutter-both">
        <div
          className={fixed ? "mx-auto" : "size-full"}
          style={
            fixed
              ? { width: fixed.width * scale, height: fixed.height * scale, overflow: "hidden" }
              : undefined
          }
        >
          <iframe
            ref={frame}
            title={props.name}
            srcDoc={srcDoc}
            // Never allow-same-origin: the opaque origin is what gives the book its own process.
            sandbox="allow-scripts"
            // Lets a video in the book take the screen.
            allow="fullscreen"
            className={`block border-0 ${fixed ? "origin-top-left" : "size-full"} ${props.dark ? "" : "bg-white"}`}
            style={
              fixed
                ? { width: fixed.width, height: fixed.height, transform: `scale(${scale})` }
                : undefined
            }
            onLoad={() => loads.current++}
          />
        </div>
      </div>
    </>
  );
}

export default function EpubViewer(props: {
  readonly name: string;
  readonly book: Book;
  readonly response: PageResponse | null;
  readonly sizeBytes: number | undefined;
  readonly loadPage: (index: number) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const [location, setLocation] = useState<EpubLocation>({ index: props.book.first });
  const [zoom, setZoom] = useState(1);
  const { resolvedTheme } = useTheme();
  const bookId = props.book.id;
  const [stopped, setStopped] = useState(() => isHeldBack(bookId));
  const { index, anchor } = location;
  const loadPage = props.loadPage;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Request the selected section from the EPUB worker.
  useEffect(() => loadPage(index), [index, loadPage]);
  const result = props.response?.index === index ? props.response.result : undefined;
  const page = result && "html" in result ? result : undefined;
  const dark = resolvedTheme === "dark" && !page?.styles?.length && !page?.fixed;
  // Choosing where to read is a request to draw it, also in a book that stopped before.
  const navigate = (target: EpubLocation) => {
    if (!props.book.chapters[target.index]) return;
    setStopped(false);
    setLocation(target);
  };
  const chapterLabel = (i: number) =>
    props.book.chapters[i]?.title ??
    (i === index ? page?.title : undefined) ??
    gt("Chapter {number}", { number: String(i + 1) });
  const named = new Set(props.book.contents.map((item) => item.index));
  const options: (EpubLocation & { title: string })[] = [
    ...props.book.contents,
    ...props.book.chapters.flatMap((_, i) =>
      named.has(i) ? [] : [{ index: i, title: chapterLabel(i) }],
    ),
  ].sort((a, b) => a.index - b.index);
  const exact = options.findIndex((option) => option.index === index && option.anchor === anchor);
  const selected = exact < 0 ? options.findIndex((option) => option.index === index) : exact;
  const title = options[selected]?.title;
  const previous = props.book.chapters.findLastIndex((chapter, i) => i < index && chapter.linear);
  const next = props.book.chapters.findIndex((chapter, i) => i > index && chapter.linear);
  const reader = useRef<HTMLDivElement>(null);
  // A button that disables itself when pressed would drop keyboard focus out of the reader.
  const keepFocusIf = (disables: boolean) => {
    if (disables) reader.current?.focus({ preventScroll: true });
  };
  const stepChapter = (target: number) => {
    const forward = target > index;
    keepFocusIf(
      !props.book.chapters.some(
        (chapter, i) => chapter.linear && (forward ? i > target : i < target),
      ),
    );
    navigate({ index: target });
  };
  const changeZoom = (value: number, limit: number) => {
    keepFocusIf(value === limit);
    setZoom(value);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {props.book.chapters.length > 1 || props.book.contents.length > 1 ? (
        <div
          className="flex min-h-10 shrink-0 items-center gap-2 border-b border-border/60 px-3 text-xs max-sm:py-1 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11"
          dir={props.book.rtl ? "rtl" : "ltr"}
        >
          <FileSurfaceAction
            label={gt("Previous chapter")}
            disabled={previous < 0}
            onPress={() => stepChapter(previous)}
          >
            {props.book.rtl ? (
              <ChevronRightIcon className="size-3.5" />
            ) : (
              <ChevronLeftIcon className="size-3.5" />
            )}
          </FileSurfaceAction>
          <div className="min-w-0 flex-1">
            <Select
              value={selected < 0 ? null : selected}
              onValueChange={(value) => {
                if (value !== null && options[value]) navigate(options[value]);
              }}
            >
              <SelectTrigger
                aria-label={gt("Chapter", { $context: "noun, book chapter picker" })}
                size="xs"
              >
                <SelectValue
                  dir={title && hasRightToLeftLetter(title) ? textDirection(title) : undefined}
                >
                  {title ?? chapterLabel(index)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {options.map((option, i) => (
                  <SelectItem
                    key={`${option.index}:${option.anchor ?? ""}`}
                    value={i}
                    label={option.title}
                  >
                    <span
                      dir={
                        hasRightToLeftLetter(option.title) ? textDirection(option.title) : undefined
                      }
                    >
                      {option.title}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <FileSurfaceAction
            label={gt("Next chapter")}
            disabled={next < 0}
            onPress={() => stepChapter(next)}
          >
            {props.book.rtl ? (
              <ChevronLeftIcon className="size-3.5" />
            ) : (
              <ChevronRightIcon className="size-3.5" />
            )}
          </FileSurfaceAction>
        </div>
      ) : null}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-1 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11">
        <span className="min-w-0 flex-1 tabular-nums" role="status">
          {gt("Chapter {page} of {count}", {
            page: String(index + 1),
            count: String(props.book.chapters.length),
          })}
          {props.sizeBytes ? ` · ${formatAttachmentSize(props.sizeBytes, messages, locale)}` : ""}
        </span>
        <FileSurfaceAction
          label={gt("Decrease reading size")}
          disabled={zoom <= 0.5}
          onPress={() => changeZoom(zoom - 0.25, 0.5)}
        >
          <MinusIcon className="size-3.5" />
        </FileSurfaceAction>
        <span className="min-w-10 text-center tabular-nums">{Math.round(zoom * 100)}%</span>
        <FileSurfaceAction
          label={gt("Increase reading size")}
          disabled={zoom >= 2}
          onPress={() => changeZoom(zoom + 0.25, 2)}
        >
          <PlusIcon className="size-3.5" />
        </FileSurfaceAction>
        <FileSurfaceAction
          label={gt("Reset reading size")}
          disabled={zoom === 1}
          onPress={() => changeZoom(1, 1)}
        >
          <RotateCcwIcon className="size-3.5" />
        </FileSurfaceAction>
      </div>
      <div
        ref={reader}
        role="region"
        aria-label={props.name}
        tabIndex={-1}
        className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {stopped ? (
          <div
            role="alert"
            className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center max-sm:[&_button]:min-h-11"
          >
            <div className="flex flex-col gap-1">
              <p className="text-sm font-medium">
                <T>This book can’t be displayed</T>
              </p>
              <p className="max-w-sm text-xs text-muted-foreground">
                <T>It stopped responding while it was being drawn.</T>
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => setStopped(false)}>
              <T>Open it again</T>
            </Button>
          </div>
        ) : page ? (
          <ReadingFrame
            key={`${bookId}:${index}:${dark}`}
            bookId={bookId}
            dark={dark}
            onStalled={() => setStopped(true)}
            page={page}
            name={`${props.name}: ${chapterLabel(index)}`}
            location={location}
            zoom={zoom}
            navigate={navigate}
          />
        ) : result && "message" in result ? (
          <div
            role="alert"
            className="flex flex-1 flex-col items-center justify-center gap-1 px-6 text-center"
          >
            <p className="text-sm font-medium">
              <T>No preview for this file</T>
            </p>
            <p className="max-w-sm text-xs text-muted-foreground">
              {previewFailureText(result, messages)}
            </p>
          </div>
        ) : (
          <FileSurfaceLoading />
        )}
      </div>
    </div>
  );
}
