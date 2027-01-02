/** Command output as chat shows it: colours, and lines that redraw in place. Like other agent
 * clients, this is not a terminal: escapes that move between rows or address the screen are dropped. */

export const TERMINAL_OUTPUT_TAIL_CHARS = 64 * 1024;

export interface TerminalOutputState {
  /** Text whose only escapes are colours and styles (SGR). */
  readonly text: string;
  /** The cursor's place in the last line, if it was redrawn, and any unfinished escape. */
  readonly pending: string;
  /** Earlier output was dropped to keep the tail bounded. */
  readonly truncated: boolean;
  /** The style in effect where the last line starts. */
  readonly linePen: Pen;
}

export const EMPTY_TERMINAL_OUTPUT: TerminalOutputState = {
  text: "",
  pending: "",
  truncated: false,
  linePen: {},
};

const ESC = "\u001b";
const RESET = `${ESC}[0m`;
const SGR = new RegExp(`${ESC}\\[[\\d;:]*m`, "gu");
const OSC = `(?:${ESC}\\]|\\u009d)`;
const STRING = `${ESC}[PX^_]`;
const STRING_END = `${ESC}\\\\|[\\u0007\\u009c\\u0018\\u001a]|(?=${ESC}[^\\\\])`;
const STRING_PAYLOAD = `[^\\u0007${ESC}\\u009c\\u0018\\u001a`;
const CSI = `(?:${ESC}\\[|\\u009b)`;
const MAX_ESCAPE = 64;

// OSC ends at a newline if its terminator is missing. Image payloads can contain newlines.
const CONTROLS = new RegExp(
  [
    `${OSC}${STRING_PAYLOAD}\\n]*(?:${STRING_END}|(?=\\n))`,
    `${STRING}${STRING_PAYLOAD}]*(?:${STRING_END})`,
    `(${OSC}|${STRING})${STRING_PAYLOAD}]*(${ESC}?)$`,
    `${CSI}[ -?]*(?:[@-~]|(?=[^ -~]))`,
    `(${CSI}[ -?]{${MAX_ESCAPE - 2},}|${ESC}[ -/]{${MAX_ESCAPE - 1},})$`,
    `${ESC}(?:[ -/]+[0-~]|[0-OQ-WYZ\\\\\`-~]|[ -/]*(?=[^ -~]))`,
    "\\r(?=\\n)|[\\0-\\u0007\\u000b\\u000c\\u000e-\\u001a\\u001c-\\u001f\\u007f\\u0085]",
  ].join("|"),
  "gu",
);
const PLAIN_LINE = /^[^\0-\u0008\u000a-\u001f\u007f\u0085\u009b\u009d\ud800-\udbff]*$/u;
const KEPT_CONTROL = new RegExp(`^${ESC}\\[(?:[\\d;:]*m|\\d*[CDG]|[012]?K)$`, "u");
const CURSOR_MOVE = new RegExp(`[\\r\\b]|${ESC}\\[\\d*[CDGK]`, "gu");
const LINE_TOKEN = new RegExp(`${ESC}\\[([\\d;:]*)([CDGKm])|[\\r\\b\\t]|[^\\r\\b\\t${ESC}]+`, "gu");
const UNFINISHED_ESCAPE = new RegExp(
  `(?:${ESC}(?:\\[[ -?]*|[ -/]*|[\\]PX^_]${ESC}?)|[\\u009b][ -?]*|[\\u009d]${ESC}?|[\\ud800-\\udbff])?$`,
  "u",
);
/** How far past a line's end a cursor escape can move. */
const MAX_COLUMN = 256;
const TAB_WIDTH = 8;
/** Pending on a redrawn line whose cursor is at its end. Erasing there changes nothing, but keeps
 * later tabs moving the cursor. */
const REDRAWN = `${ESC}[K`;

function simplifyControl(
  sequence: string,
  unfinishedString?: string,
  escape = "",
  oversizedEscape?: string,
): string {
  if (unfinishedString !== undefined) return unfinishedString + escape;
  // An ignored opener still consumes the rest of the sequence when the next chunk arrives.
  if (oversizedEscape !== undefined) {
    return oversizedEscape.startsWith(`${ESC}[`) || oversizedEscape.startsWith("\u009b")
      ? `${ESC}[?`
      : `${ESC}(`;
  }
  if (
    sequence === "\u0085" ||
    sequence === "\u000b" ||
    sequence === "\u000c" ||
    sequence === `${ESC}E`
  )
    return "\n";
  if (sequence === `${ESC}c`) return RESET;
  if (sequence.startsWith("\u009b")) sequence = `${ESC}[${sequence.slice(1)}`;
  if (sequence.length <= MAX_ESCAPE && KEPT_CONTROL.test(sequence)) return sequence;
  return sequence === `${ESC}[J` || sequence === `${ESC}[0J` ? `${ESC}[K` : "";
}

function advancePen(pen: Pen, text: string): Pen {
  const reset = text.lastIndexOf(RESET);
  if (reset !== -1) {
    pen = {};
    text = text.slice(reset + RESET.length);
  }
  for (const [sequence] of text.matchAll(SGR)) pen = applySgr(pen, sequence);
  return pen;
}

/** Runs one line's cursor moves and erases, so later characters overwrite earlier ones. */
function foldLine(line: string, linePen: Pen) {
  if (line.search(CURSOR_MOVE) === -1) {
    return { text: line, cursor: "", pen: advancePen(linePen, line) };
  }
  let pen = linePen;
  const characters: Array<string> = [];
  const styles: Array<string> = [];
  let style = penSgr(pen);
  let column = 0;
  const padTo = (width: number) => {
    for (let blank = characters.length; blank < width; blank += 1) {
      characters[blank] = " ";
      styles[blank] = RESET;
    }
  };
  for (const [token, param = "", final] of line.matchAll(LINE_TOKEN)) {
    const count = Math.max(1, Number(param));
    if (final === "m") {
      pen = applySgr(pen, token);
      style = penSgr(pen);
    } else if (final === "K") {
      if (Number(param) === 1) {
        characters.fill(" ", 0, column + 1);
        styles.fill(RESET, 0, column + 1);
      } else {
        characters.length = Number(param) === 0 ? Math.min(characters.length, column) : 0;
        styles.length = characters.length;
      }
    } else if (token === "\r") column = 0;
    else if (token === "\b") column = Math.max(0, column - 1);
    else if (token === "\t") {
      column += TAB_WIDTH - (column % TAB_WIDTH);
      // Blanks written past the line's end keep the cursor on text, so the next chunk can find it.
      padTo(column);
    } else if (final !== undefined) {
      const target =
        final === "G" ? count - 1 : final === "C" ? column + count : Math.max(0, column - count);
      column = Math.min(target, Math.max(characters.length, MAX_COLUMN));
    } else {
      padTo(column);
      for (const character of token) {
        characters[column] = character;
        styles[column] = style;
        column += 1;
      }
    }
  }
  let text = "";
  let written = penSgr(linePen);
  for (const [index, character] of characters.entries()) {
    if (styles[index] !== written) text += written = styles[index]!;
    text += character;
  }
  if (style !== written) text += style;
  const offset = column - characters.length;
  const cursor =
    offset === 0
      ? REDRAWN
      : column === 0
        ? "\r"
        : `${ESC}[${Math.abs(offset)}${offset < 0 ? "D" : "C"}`;
  return { text, cursor, pen };
}

function foldTerminalOutput(
  line: string,
  linePending: string,
  chunk: string,
  linePen: Pen,
): Pick<TerminalOutputState, "text" | "pending" | "linePen"> {
  // Only a tab needs to know the line was redrawn, so other chunks do not fold the line again.
  const redrawn = linePending.startsWith(REDRAWN) && !chunk.includes("\t");
  const raw = line + (redrawn ? linePending.slice(REDRAWN.length) : linePending) + chunk;
  const controlled = raw.replace(CONTROLS, simplifyControl);
  const end = controlled.search(UNFINISHED_ESCAPE);
  let clean = controlled.slice(0, end);
  let pending = controlled.slice(end);
  // A trailing return may be part of a split CRLF. Only a later write makes it a redraw.
  const returned = clean.endsWith("\r");
  if (returned) {
    clean = clean.replace(/\r+$/u, "");
    pending = `\r${pending}`;
  }
  const cursorMove = new RegExp(CURSOR_MOVE.source, CURSOR_MOVE.flags);
  const lastLine = clean.lastIndexOf("\n") + 1;
  let start = 0;
  let pen = linePen;
  let text = "";
  for (let match = cursorMove.exec(clean); match !== null; match = cursorMove.exec(clean)) {
    const at = clean.lastIndexOf("\n", match.index) + 1;
    const newline = clean.indexOf("\n", match.index);
    pen = advancePen(pen, clean.slice(start, at));
    text += clean.slice(start, at);
    if (newline === -1) {
      const folded = foldLine(clean.slice(at), pen);
      return {
        text: text + folded.text,
        pending: returned ? pending : folded.cursor + pending,
        linePen: pen,
      };
    }
    const folded = foldLine(clean.slice(at, newline).replace(/\r+$/u, ""), pen);
    text += folded.text + "\n";
    pen = folded.pen;
    start = cursorMove.lastIndex = newline + 1;
  }
  return {
    text: text + clean.slice(start),
    pending: redrawn && !returned && lastLine === 0 ? REDRAWN + pending : pending,
    linePen: advancePen(pen, clean.slice(start, lastLine)),
  };
}

const DETACHED_MARK = /[\p{Mark}\p{Default_Ignorable_Code_Point}\uDC00-\uDFFF]/u;
const EMOJI_MODIFIER = /\p{Emoji_Modifier}/u;
const EMOJI_MODIFIER_BASE = /\p{Emoji_Modifier_Base}/u;
const VARIATION_SELECTOR = /\p{Variation_Selector}/u;
const REGIONAL_INDICATOR = /\p{Regional_Indicator}/u;

/** The emoji base a modifier after `preceding` would attach to, past any variation selectors. */
function emojiBaseBefore(preceding: Iterable<string>): string | undefined {
  for (const character of preceding) {
    if (!VARIATION_SELECTOR.test(character)) {
      return EMOJI_MODIFIER_BASE.test(character) ? character : undefined;
    }
  }
  return undefined;
}

function isDetachedTailStart(
  character: string,
  precedingCharacters: () => Iterable<string>,
): boolean {
  if (DETACHED_MARK.test(character)) return true;
  if (EMOJI_MODIFIER.test(character)) return emojiBaseBefore(precedingCharacters()) !== undefined;
  if (REGIONAL_INDICATOR.test(character)) {
    let odd = false;
    for (const preceding of precedingCharacters()) {
      if (!REGIONAL_INDICATOR.test(preceding)) break;
      odd = !odd;
    }
    return odd;
  }
  return false;
}

function* previousCharacters(text: string, end: number): Generator<string> {
  while (end > 0) {
    if (text[end - 1] === "m") {
      let start = end - 1;
      while (start > 0 && /[0-9;:]/u.test(text[start - 1]!)) start -= 1;
      if (start >= 2 && text.startsWith(`${ESC}[`, start - 2)) {
        end = start - 2;
        continue;
      }
    }
    const pair = end >= 2 ? text.codePointAt(end - 2)! : 0;
    const start = end - (pair > 0xffff ? 2 : 1);
    yield text.slice(start, end);
    end = start;
  }
}

function wholeCharacterStart(text: string, start: number): number {
  while (start > 0 && start < text.length) {
    const character = String.fromCodePoint(text.codePointAt(start)!);
    if (!isDetachedTailStart(character, () => previousCharacters(text, start))) break;
    start += character.length;
  }
  return start;
}

// V8 slices can pin a multi-megabyte input in the command history. Joining two nonempty
// pieces copies just the retained UTF-16 units, including any split surrogate.
function copyTail(text: string): string {
  return [text.slice(0, 1), text.slice(1)].join("");
}

/** Keeps the end of the text in its colours, starting on a fresh line when one is near the cut. */
function keepTail(text: string, maxChars: number) {
  if (text.length <= maxChars) return { text, cut: false, truncated: false };
  let start = text.length - maxChars;
  if (text[start - 1] !== "\n") {
    const newline = text.indexOf("\n", start);
    if (newline !== -1 && newline - start < maxChars / 4) start = newline + 1;
  }
  if (text[start - 1] !== "\n") {
    const escape = text.lastIndexOf(ESC, start - 1);
    if (escape !== -1) start = Math.max(start, text.indexOf("m", escape) + 1);
    start = wholeCharacterStart(text, start);
  }
  const { style, truncated } = restoreTailStyle(text.slice(0, start));
  return { text: style + text.slice(start), cut: true, truncated };
}

function restoreTailStyle(dropped: string) {
  const style = penSgr(advancePen({}, dropped));
  return { style: style === RESET ? "" : style, truncated: dropped.replace(SGR, "") !== "" };
}

export function appendTerminalOutput(
  state: TerminalOutputState,
  chunk: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): TerminalOutputState {
  const oversized = chunk.length > 2 * maxChars;
  const appendsInPlace =
    state.pending === "" || (state.pending === REDRAWN && !chunk.includes("\t"));
  if (appendsInPlace && PLAIN_LINE.test(chunk)) {
    const length = state.text.length + chunk.length;
    if (length <= maxChars) return { ...state, text: state.text + chunk };
    // Cut a long, unstyled line before flattening the retained tail and incoming text.
    if (!/[\n\u001b]/u.test(state.text)) {
      const start = length - maxChars;
      const text =
        start < state.text.length
          ? state.text.slice(wholeCharacterStart(state.text, start)) + chunk
          : chunk.slice(wholeCharacterStart(chunk, start - state.text.length));
      return { ...state, text: oversized ? copyTail(text) : text, truncated: true };
    }
  }
  // Only the current line can still change.
  const settled = state.text.lastIndexOf("\n") + 1;
  const folded = foldTerminalOutput(state.text.slice(settled), state.pending, chunk, state.linePen);
  const { text, cut, truncated } = keepTail(state.text.slice(0, settled) + folded.text, maxChars);
  return {
    text: oversized ? copyTail(text) : text,
    pending: oversized ? copyTail(folded.pending) : folded.pending,
    linePen: cut && !text.includes("\n") ? {} : folded.linePen,
    truncated: state.truncated || truncated,
  };
}

/** Keeps settled lines in chunks so short writes only have to fold the open line. */
export class TerminalOutputBuffer {
  private style = "";
  private settled = "";
  private start = 0;
  private recent = "";
  private line = "";
  private pending = "";
  private linePen: Pen = {};
  private hasDropped = false;

  private readonly maxChars: number;

  constructor(maxChars = TERMINAL_OUTPUT_TAIL_CHARS) {
    this.maxChars = maxChars;
  }

  get truncated(): boolean {
    return this.hasDropped;
  }

  append(chunk: string): void {
    const folded = foldTerminalOutput(this.line, this.pending, chunk, this.linePen);
    const lineStart = folded.text.lastIndexOf("\n") + 1;
    this.recent += folded.text.slice(0, lineStart);
    this.line = folded.text.slice(lineStart);
    this.linePen = folded.linePen;
    const oversized = chunk.length > 2 * this.maxChars;
    this.pending = oversized ? copyTail(folded.pending) : folded.pending;
    if (oversized || !this.dropSettledLines()) {
      const combined = this.style + this.settled.slice(this.start) + this.recent + this.line;
      const { text, cut, truncated } = keepTail(combined, this.maxChars);
      this.hasDropped ||= truncated;
      const kept = oversized ? copyTail(text) : text;
      const keptLineStart = kept.lastIndexOf("\n") + 1;
      this.settled = kept.slice(0, keptLineStart);
      this.line = kept.slice(keptLineStart);
      this.style = this.recent = "";
      this.start = 0;
      if (cut && keptLineStart === 0) this.linePen = {};
    } else if (this.recent.length > this.maxChars / 4) {
      this.settle();
    }
  }

  read(): TerminalOutputState {
    this.settle();
    return {
      text: this.settled + this.line,
      pending: this.pending,
      truncated: this.hasDropped,
      linePen: this.linePen,
    };
  }

  // Keep the same line boundary as keepTail without joining the retained text.
  private dropSettledLines(): boolean {
    const { style, settled, start, maxChars } = this;
    const kept = style.length + settled.length - start + this.recent.length + this.line.length;
    if (kept <= maxChars) return true;
    const cut = start + kept - maxChars - style.length;
    if (cut <= start) return false;
    const newline = settled.indexOf("\n", cut - 1);
    if (newline === -1 || newline === settled.length - 1 || newline - cut >= maxChars / 4) {
      return false;
    }
    const dropped = restoreTailStyle(style + settled.slice(start, newline + 1));
    this.style = dropped.style;
    this.start = newline + 1;
    this.hasDropped ||= dropped.truncated;
    return true;
  }

  private settle(): void {
    if (this.style === "" && this.start === 0 && this.recent === "") return;
    this.settled = [this.style, this.settled.slice(this.start), this.recent].join("");
    this.style = this.recent = "";
    this.start = 0;
  }
}

export function normalizeTerminalOutput(
  text: string,
  maxChars: number = TERMINAL_OUTPUT_TAIL_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, text, maxChars);
  return { text: state.text, truncated: state.truncated };
}

/** Strips escapes from diagnostics while preserving their line breaks and carriage returns. */
export function stripTerminalOutputEscapes(text: string): string {
  const plain = text.replace(CONTROLS, (sequence) => (sequence === "\r" ? "\r" : ""));
  return plain.slice(0, plain.search(UNFINISHED_ESCAPE));
}

export function terminalOutputPlainText(text: string): string {
  return foldTerminalOutput("", "", text, {}).text.replace(SGR, "");
}

export interface TerminalSpan {
  readonly text: string;
  readonly style: TerminalSpanStyle | null;
}

export interface TerminalSpanStyle {
  /** CSS colours, already resolved against the palette. */
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly fontWeight?: "600";
  readonly opacity?: number;
  readonly fontStyle?: "italic";
  readonly textDecorationLine?: "underline" | "line-through" | "underline line-through";
}

export const TERMINAL_PALETTES = {
  dark: [
    "#3b4048",
    "#f47067",
    "#57ab5a",
    "#c69026",
    "#539bf5",
    "#b083f0",
    "#39c5cf",
    "#adbac7",
    "#768390",
    "#ff938a",
    "#6bc46d",
    "#daaa3f",
    "#6cb6ff",
    "#dcbdfb",
    "#56d4dd",
    "#cdd9e5",
  ],
  light: [
    "#24292f",
    "#cf222e",
    "#116329",
    "#7d4e00",
    "#0550ae",
    "#8250df",
    "#1b7c83",
    "#6e7781",
    "#57606a",
    "#a40e26",
    "#1a7f37",
    "#633c01",
    "#0969da",
    "#6639ba",
    "#3192aa",
    "#8c959f",
  ],
} as const;

/** Resolves the SGR parameters that set a foreground colour. */
function cssColor(params: string, palette: ReadonlyArray<string>): string {
  const [code = 0, , ...values] = params.split(";").map(Number);
  if (code !== 38) return palette[code < 90 ? code - 30 : code - 82]!;
  if (values.length === 3) return `rgb(${values.join(",")})`;
  const index = values[0]!;
  if (index < 16) return palette[index]!;
  if (index >= 232) {
    const level = 8 + (index - 232) * 10;
    return `rgb(${level},${level},${level})`;
  }
  const cube = index - 16;
  const channel = (value: number) => (value === 0 ? 0 : 55 + value * 40);
  return `rgb(${channel(Math.floor(cube / 36))},${channel(Math.floor(cube / 6) % 6)},${channel(cube % 6)})`;
}

type Rgb = readonly [number, number, number];

function parseCssColor(color: string): Rgb | undefined {
  if (color.startsWith("#") && color.length === 7) {
    return [1, 3, 5].map((offset) =>
      Number.parseInt(color.slice(offset, offset + 2), 16),
    ) as unknown as Rgb;
  }
  const match = /^rgb\((\d+),(\d+),(\d+)\)$/u.exec(color);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([r, g, b]: Rgb): number {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [first, second] = [luminance(a), luminance(b)];
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

interface Pen {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  inverse?: boolean;
  /** SGR parameters that select each colour as a foreground. */
  color?: string | undefined;
  backgroundColor?: string | undefined;
}

// Colon color sub-parameters carry an optional color-space id absent from the semicolon form.
function csiParams(params: string): Array<number> {
  const numbers: Array<number> = [];
  // After a semicolon-form 38/48/58 the next part is its mode, then that many
  // colour values; tracking them keeps a value from being read as a code.
  let pending: "code" | "mode" | number = "code";
  for (const part of params.split(";")) {
    const sub = part.split(":").map(Number);
    const head = sub[0]!;
    if (typeof pending === "number") {
      numbers.push(head);
      pending = pending > 1 ? pending - 1 : "code";
      continue;
    }
    if (pending === "mode") {
      pending = "code";
      if (sub.length === 1) {
        numbers.push(head);
        if (head === 5 || head === 2) pending = head === 5 ? 1 : 3;
        continue;
      }
      // xterm also takes the mode's fields after colons (`38;2:255:0:0`).
      if (head === 2 && sub.length >= 5) sub.splice(1, 1);
      numbers.push(...sub.slice(0, head === 5 ? 2 : head === 2 ? 4 : 1));
      continue;
    }
    if (sub.length === 1) {
      numbers.push(head);
      if (head === 38 || head === 48 || head === 58) pending = "mode";
      continue;
    }
    if (head !== 38 && head !== 48 && head !== 58) {
      // Other sub-parameters pick a style variant (`4:3` curly underline); keep
      // only the head, except that `4:0` turns underline off.
      numbers.push(head === 4 && sub[1] === 0 ? 24 : head);
      continue;
    }
    if (sub[1] === 2 && sub.length >= 6) sub.splice(2, 1);
    // The group is one parameter, so fields past its mode's length must not
    // leak out as SGR codes of their own. Indexed colour has no colour-space id.
    numbers.push(...sub.slice(0, sub[1] === 5 ? 3 : sub[1] === 2 ? 5 : 2));
  }
  return numbers;
}

function applySgr(pen: Pen, sequence: string): Pen {
  const codes = csiParams(sequence.slice(2, -1));
  let next = { ...pen };
  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!;
    if (code === 0) next = {};
    else if (code === 1) next.bold = true;
    else if (code === 2) next.dim = true;
    else if (code === 3) next.italic = true;
    else if (code === 4) next.underline = true;
    else if (code === 7) next.inverse = true;
    else if (code === 9) next.strike = true;
    else if (code === 22) next.bold = next.dim = false;
    else if (code === 23) next.italic = false;
    else if (code === 24) next.underline = false;
    else if (code === 27) next.inverse = false;
    else if (code === 29) next.strike = false;
    else if (code >= 30 && code <= 37) next.color = `${code}`;
    else if (code >= 90 && code <= 97) next.color = `${code}`;
    else if (code >= 40 && code <= 47) next.backgroundColor = `${code - 10}`;
    else if (code >= 100 && code <= 107) next.backgroundColor = `${code - 10}`;
    else if (code === 39) next.color = undefined;
    else if (code === 49) next.backgroundColor = undefined;
    else if (code === 38 || code === 48 || code === 58) {
      const mode = codes[index + 1];
      if (mode !== 2 && mode !== 5) {
        index += 1;
        continue;
      }
      const rgb = mode === 2;
      const values = codes.slice(index + 2, index + (rgb ? 5 : 3));
      index += rgb ? 4 : 2;
      if (values.length < (rgb ? 3 : 1) || values.some((value) => value > 255)) continue;
      const color = `38;${rgb ? 2 : 5};${values.join(";")}`;
      // Nothing renders 58, the underline colour.
      if (code === 38) next.color = color;
      if (code === 48) next.backgroundColor = color;
    }
  }
  return next;
}

/** One sequence that sets exactly this pen, whatever was active before. */
function penSgr(pen: Pen): string {
  const codes = [
    "0",
    pen.bold && "1",
    pen.dim && "2",
    pen.italic && "3",
    pen.underline && "4",
    pen.inverse && "7",
    pen.strike && "9",
    pen.color,
    pen.backgroundColor?.replace(/^\d+/u, (code) => `${Number(code) + 10}`),
  ];
  return `${ESC}[${codes.filter(Boolean).join(";")}m`;
}

const DIM_OPACITY = 0.65;

function spanStyle(pen: Pen, palette: ReadonlyArray<string>): TerminalSpanStyle | null {
  let color = pen.color && cssColor(pen.color, palette);
  let backgroundColor = pen.backgroundColor && cssColor(pen.backgroundColor, palette);
  if (pen.inverse) [color, backgroundColor] = [backgroundColor, color ?? palette[7]];
  // Badges like "PASS" on green assume a terminal's own palette; keep their text readable.
  if (backgroundColor !== undefined) {
    const background = parseCssColor(backgroundColor);
    const foreground = color === undefined ? undefined : parseCssColor(color);
    if (
      background !== undefined &&
      (foreground === undefined || contrastRatio(foreground, background) < 3)
    ) {
      color = luminance(background) > 0.3 ? "#1f2328" : "#ffffff";
    }
  }
  // Span opacity would fade the background too; terminals dim only the text.
  const dimmedForeground =
    pen.dim && backgroundColor !== undefined && color !== undefined
      ? parseCssColor(color)
      : undefined;
  if (dimmedForeground !== undefined) {
    color = `rgba(${dimmedForeground.join(",")},${DIM_OPACITY})`;
  }
  const textDecorationLine = pen.underline
    ? pen.strike
      ? "underline line-through"
      : "underline"
    : pen.strike
      ? "line-through"
      : undefined;
  const style: TerminalSpanStyle = {
    ...(color === undefined ? {} : { color }),
    ...(backgroundColor === undefined ? {} : { backgroundColor }),
    ...(pen.bold ? { fontWeight: "600" } : {}),
    ...(pen.dim && dimmedForeground === undefined ? { opacity: DIM_OPACITY } : {}),
    ...(pen.italic ? { fontStyle: "italic" } : {}),
    ...(textDecorationLine === undefined ? {} : { textDecorationLine }),
  };
  return Object.keys(style).length === 0 ? null : style;
}

/** Caps styled spans at maxSpans, then emits one plain remainder to bound DOM/native nodes. */
export function terminalOutputSpans(
  text: string,
  palette: ReadonlyArray<string>,
  maxSpans = 2_000,
): ReadonlyArray<TerminalSpan> {
  const spans: Array<TerminalSpan> = [];
  let pen: Pen = {};
  let cursor = 0;
  for (const match of text.matchAll(SGR)) {
    if (match.index > cursor) {
      spans.push({ text: text.slice(cursor, match.index), style: spanStyle(pen, palette) });
    }
    cursor = match.index + match[0].length;
    pen = applySgr(pen, match[0]);
    if (spans.length >= maxSpans) {
      pen = {};
      break;
    }
  }
  const rest = text.slice(cursor).replace(SGR, "");
  if (rest !== "") spans.push({ text: rest, style: spanStyle(pen, palette) });
  return spans;
}
