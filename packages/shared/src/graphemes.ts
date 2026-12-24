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
