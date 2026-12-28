import { setUnfinishedMark, wasLeftUnfinished } from "./epubUnfinished";

const PING_MS = 1_000;
/** Pings in a row a frame may leave unanswered: a long chapter takes seconds to lay out. */
const MAX_MISSED = 10;
/** Answers in a row after which a chapter counts as drawn. Painting follows the first of them. */
const SETTLED = 3;

interface WatchedFrame {
  readonly book: string;
  readonly element: HTMLIFrameElement;
  readonly ping: () => void;
  readonly stop: () => void;
  timer: number;
  /** It was given its book, which can only have happened while its process still answered. */
  opened: boolean;
  settled: boolean;
  waiting: boolean;
  answered: number;
  missed: number;
  /** Something besides books may have hung the process. */
  shared: boolean;
}

/** Sandboxed frames share a process, so one that hangs silences every other. */
const frames = new Set<WatchedFrame>();

/** Previews of other kinds, such as an HTML page with an endless loop, share that process too. */
function sharesProcess({ element }: WatchedFrame) {
  const books = new Set([...frames].map((frame) => frame.element));
  return [...new Set([document, element.ownerDocument])].some((shown) =>
    Array.from(shown.querySelectorAll<HTMLIFrameElement>("iframe[sandbox]")).some(
      (other) => !books.has(other) && !other.sandbox.contains("allow-same-origin"),
    ),
  );
}

const isDrawing = (frame: WatchedFrame) => frame.opened && !frame.settled;
/** Frames still drawing when the process went silent; one that had settled is less likely the cause. */
const suspectsNow = () => [...frames].filter((frame) => frame.missed > 1 && isDrawing(frame));
const isToBlame = (frame: WatchedFrame) => {
  const suspects = suspectsNow();
  return suspects.length === 1 && suspects[0] === frame && !frame.shared;
};

function forget(frame: WatchedFrame, blamed: boolean) {
  window.clearInterval(frame.timer);
  frames.delete(frame);
  if (blamed) setUnfinishedMark(frame.book, true);
  else if (isDrawing(frame) && ![...frames].some((f) => f.book === frame.book && isDrawing(f)))
    setUnfinishedMark(frame.book, false);
}

/** Removes the likely cause and gives the others another chance; without one, removes them all. */
function stopSilentFrames() {
  const silent = [...frames].filter((frame) => frame.missed > 1);
  const suspects = suspectsNow();
  const blamed = suspects.filter(isToBlame);
  const stopped = suspects.length ? suspects : silent;
  for (const frame of silent) if (!stopped.includes(frame)) frame.missed = 0;
  for (const frame of stopped) {
    forget(frame, blamed.includes(frame));
    frame.stop();
  }
}

function tick(frame: WatchedFrame) {
  if (!frame.waiting) {
    frame.missed = 0;
    frame.shared = false;
    frame.answered++;
    if (!frame.settled && frame.answered >= SETTLED) {
      frame.settled = true;
      if (![...frames].some((other) => other.book === frame.book && isDrawing(other)))
        setUnfinishedMark(frame.book, false);
    }
    frame.waiting = true;
    frame.ping();
  } else {
    frame.answered = 0;
    frame.missed++;
    frame.shared ||= sharesProcess(frame);
  }
  if (isDrawing(frame)) setUnfinishedMark(frame.book, true);
  if (frame.missed >= MAX_MISSED) stopSilentFrames();
}

/**
 * Watches whether a book's frame answers, which a hostile book can end without any event here.
 * Counting ticks rather than time keeps a computer's sleep from looking like a hang.
 */
export function watchEpubFrame(options: Pick<WatchedFrame, "book" | "element" | "ping" | "stop">) {
  const frame: WatchedFrame = {
    ...options,
    timer: 0,
    opened: false,
    settled: false,
    waiting: true,
    answered: 0,
    missed: 0,
    shared: false,
  };
  frame.timer = window.setInterval(() => tick(frame), PING_MS);
  frames.add(frame);
  const leave = () => {
    if (frames.has(frame)) forget(frame, isToBlame(frame));
  };
  window.addEventListener("pagehide", leave);
  return {
    /** Call before the book is handed over, so a freeze that follows at once leaves the mark. */
    opening() {
      frame.opened = true;
      frame.settled = false;
      frame.answered = 0;
      setUnfinishedMark(frame.book, true);
    },
    answer() {
      frame.waiting = false;
    },
    /** The frame shows something that is not the book. */
    strayed() {
      if (!frames.has(frame)) return;
      forget(frame, true);
      frame.stop();
    },
    leave() {
      window.removeEventListener("pagehide", leave);
      leave();
    },
  };
}

/** Whether to leave a book closed until the reader asks for it. */
export const isHeldBack = (book: string) =>
  wasLeftUnfinished(book) && ![...frames].some((frame) => frame.book === book && isDrawing(frame));
