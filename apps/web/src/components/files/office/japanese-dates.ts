// The engine formats dates but does not know Japanese eras (`g`, `e`) and weekdays (`aaa`), nor the built-in formats
// that a Japanese Excel uses without writing their codes.

const SHORT_ERA = '[$-411]ge"."m"."d';
const LONG_ERA = '[$-411]ggge"年"m"月"d"日"';
const YEAR_MONTH = 'yyyy"年"m"月"';
const MONTH_DAY = 'm"月"d"日"';

/** The number format ids Excel leaves to the file's language, as Japanese (ECMA-376 Part 1, 18.8.30). */
export const JAPANESE_BUILT_IN_FORMATS: ReadonlyMap<number, string> = new Map([
  [27, SHORT_ERA],
  [28, LONG_ERA],
  [29, LONG_ERA],
  [30, "m/d/yy"],
  [31, 'yyyy"年"m"月"d"日"'],
  [32, 'h"時"mm"分"'],
  [33, 'h"時"mm"分"ss"秒"'],
  [34, YEAR_MONTH],
  [35, MONTH_DAY],
  [36, SHORT_ERA],
  [50, SHORT_ERA],
  [51, LONG_ERA],
  [52, YEAR_MONTH],
  [53, MONTH_DAY],
  [54, LONG_ERA],
  [55, YEAR_MONTH],
  [56, MONTH_DAY],
  [57, SHORT_ERA],
  [58, LONG_ERA],
]);

/** Each era's first day as a serial number, its year 0, and its names. */
const ERAS = [
  { from: 43586, zero: 2018, names: ["R", "令", "令和"] },
  { from: 32516, zero: 1988, names: ["H", "平", "平成"] },
  { from: 9856, zero: 1925, names: ["S", "昭", "昭和"] },
  { from: 4595, zero: 1911, names: ["T", "大", "大正"] },
  { from: 1, zero: 1867, names: ["M", "明", "明治"] },
] as const;

const LAST_SERIAL = 2_958_465;

// Quoted, escaped and bracketed text, `General` and the exponent of `0.00E+00` hold letters that are no date part.
const TOKENS = /"[^"]*"|[\\_*].|\[[^\]]*\]|General|e[+-]|g+|e+|a{3,4}(?!a)/gis;
const LANGUAGE = /\[\$[^\]-]*-([^\],]+)/;
const JAPANESE = /^(?:[\dA-F]*411|ja(?:-.*)?)$/i;

export type JapaneseDateFormat = {
  /** The format with a Western year and an English weekday, for a value not known yet. */
  readonly western: string;
  /** The format with the era and weekday of a date spelled out; the engine formats the rest. */
  readonly on: (serial: number) => string | undefined;
};

/** Reads a number format with parts only Excel knows; undefined when the engine can format it by itself. */
export function japaneseDateFormat(
  code: string,
  japaneseFile: boolean,
): JapaneseDateFormat | undefined {
  const language = LANGUAGE.exec(code)?.[1];
  const japanese = language ? JAPANESE.test(language) : japaneseFile;
  const kinds = new Set<string>();
  const replace = (part: (kind: string, length: number) => string) =>
    code.replace(TOKENS, (token) => {
      const kind = /^(?:g+|e+|a+)$/i.test(token) ? token[0]!.toLowerCase() : "";
      if (!kind) return token;
      kinds.add(kind);
      return part(kind, token.length);
    });
  const western =
    replace((kind, length) =>
      kind === "g" ? "" : kind === "e" ? "yyyy" : length === 3 ? "ddd" : "dddd",
    ) || "yyyy/m/d";
  if (kinds.size === 0) return undefined;
  // A number with its unit unquoted (`0 kg`), which some writers leave: no date has digit placeholders but in seconds.
  if (/[0#?]/.test(code.replace(TOKENS, "").replace(/s\.0+/gi, ""))) return undefined;
  // Outside Japanese, a lone `e` is the Western year.
  const eras = language !== undefined || kinds.has("g");
  return {
    western,
    on: (serial) => {
      const day = Math.floor(serial);
      const era = ERAS.find(({ from }) => day >= from);
      if (!japanese || !era || day > LAST_SERIAL) return undefined;
      // Excel counts a 29 February 1900 that never was, so the days before it are one off.
      const year = new Date(Date.UTC(1899, 11, day < 60 ? 31 : 30) + day * 86_400_000);
      const eraYear = year.getUTCFullYear() - era.zero;
      return replace((kind, length) => {
        if (kind === "g") return `"${era.names[Math.min(length, 3) - 1]}"`;
        if (kind === "a") return `"${"土日月火水木金"[day % 7]}${length === 3 ? "" : "曜日"}"`;
        if (!eras) return "yyyy";
        if (eraYear === 1 && /gannen/i.test(language ?? "")) return '"元"';
        return `"${String(eraYear).padStart(length, "0")}"`;
      });
    },
  };
}
