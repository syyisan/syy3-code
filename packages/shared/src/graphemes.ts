let segmenter: Intl.Segmenter | undefined;

const isSinhalaConsonant = (code: number) => code >= 0x0d9a && code <= 0x0dc6;

function continuesCluster(text: string, end: number): boolean {
  // Segmenter can put a dependent vowel sign (Myanmar ါ) in its own cluster.
  if (/^\p{M}/u.test(text.slice(end, end + 2))) return true;

  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  // NFKC spells Thai ำ and Lao ຳ as nikhahit + aa across two ICU clusters.
  if ((prev === 0x0e4d && next === 0x0e32) || (prev === 0x0ecd && next === 0x0eb2)) {
    return true;
  }

  // Sinhala conjuncts use al-lakuna + ZWJ (or ZWJ + al-lakuna), outside UAX #29 GB9c.
  return (
    end >= 3 &&
    isSinhalaConsonant(next) &&
    ((prev === 0x200d && text.charCodeAt(end - 2) === 0x0dca) ||
      (prev === 0x0dca && text.charCodeAt(end - 2) === 0x200d)) &&
    isSinhalaConsonant(text.charCodeAt(end - 3))
  );
}

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
function graphemeSegmenter(): Intl.Segmenter {
  // oxlint-disable-next-line t3code/no-hermes-unsupported-apis -- server and web only; mobile uses graphemeCutIndex from ./String
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

/** The letter holding `text[index]`; `index` must be inside `text`. */
export function graphemeBounds(text: string, index: number): { start: number; end: number } {
  const segments = graphemeSegmenter().segment(text);
  const cluster = segments.containing(index)!;
  let start = cluster.index;
  let end = start + cluster.segment.length;
  while (start > 0 && continuesCluster(text, start)) {
    start = segments.containing(start - 1)!.index;
  }
  while (end < text.length && continuesCluster(text, end)) {
    end += segments.containing(end)!.segment.length;
  }
  return { start, end };
}

/**
 * Up to `limit` UTF-16 units of `text` without splitting a flag, joined emoji or accented letter.
 * A first cluster longer than `limit` is cut between code points so some text is always kept.
 */
export function graphemePrefix(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;

  // Adjacent ASCII units break except for CRLF. Non-ASCII needs the full cluster rules.
  if (
    Number.isInteger(limit) &&
    text.charCodeAt(limit - 1) < 128 &&
    text.charCodeAt(limit) < 128 &&
    !(text[limit - 1] === "\r" && text[limit] === "\n")
  ) {
    return text.slice(0, limit);
  }

  // Include the code point at the cut without copying a potentially huge tail into ICU.
  const end = graphemeBounds(text.slice(0, limit + 2), limit).start;
  return end > 0 ? text.slice(0, end) : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

/** `graphemePrefix` for limits that count code points instead of UTF-16 units. */
export function graphemePrefixByCodePoints(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let units = 0;
  let count = 0;
  for (const character of text) {
    if (count++ === limit) return graphemePrefix(text, units);
    units += character.length;
  }
  return text;
}

const isFlagIndicator = (text: string, index: number) =>
  text.charCodeAt(index) === 0xd83c &&
  text.charCodeAt(index + 1) >= 0xdde6 &&
  text.charCodeAt(index + 1) <= 0xddff;

/** `index`, moved back to the start of its flag when it is inside a run of flags. */
function flagPairStart(text: string, index: number): number {
  const at = isFlagIndicator(text, index - 1) ? index - 1 : index;
  if (!isFlagIndicator(text, at)) return index;
  let run = at;
  while (isFlagIndicator(text, run - 2)) run -= 2;
  return at - ((at - run) % 4);
}

/**
 * Up to the last `limit` UTF-16 units of `text`, without the half of a cluster the cut runs through.
 * A final cluster longer than `limit` is cut between code points so some text is always kept.
 */
export function graphemeSuffix(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  const start = text.length - limit;
  // 64 units cover any real cluster, but flags pair up from the start of their run.
  const from = flagPairStart(text, Math.max(0, start - 64));
  const bounds = graphemeBounds(text.slice(from), start - from);
  const cut = from + bounds.start === start ? start : from + bounds.end;
  return cut < text.length ? text.slice(cut) : text.slice(start).replace(/^[\uDC00-\uDFFF]/u, "");
}
