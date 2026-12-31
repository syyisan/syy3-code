/**
 * Guesses which language a comment or description is written in, from its letters and a few common
 * words. It only has to answer "can this reader read it already?", so every doubtful case says so
 * instead of guessing.
 */

/** `none`: nothing to read besides code and links. `unknown`: too short or too mixed to tell. */
export type ProseLanguageMatch = "none" | "unknown" | "same" | "other";

// Enough to judge the longest bodies hosts accept without scanning all of one.
const SCAN_LENGTH = 20_000;
/** Below this many Latin letters' worth of text, a guess is a coin toss: "LGTM", "Fix typo". */
const MIN_WEIGHT = 12;
/** One ideograph, kana or Hangul syllable says about as much as three Latin letters. */
const CJK_WEIGHT = 3;
/** Mixed text: with this share in the reader's language they can follow it. */
const READABLE_SHARE = 0.4;
/** With this share it is offered, but not worth sending unasked. */
const DOUBTFUL_SHARE = 0.2;

const LATIN_WORDS: Readonly<Record<string, string>> = {
  en: "the of and to is that for with this when not are was from by have be on it as at or an but if we you can should does after before into fix add remove update use make allow support",
  de: "der die das und ist nicht mit für auf ein eine den dem zu von wird werden im bei wenn auch sich oder aber ich wir kann nach beim",
  fr: "le la les des et est dans pour une un que qui pas sur avec ne au aux du ce cette sont être nous vous lors il je quand mais",
  es: "el la los las que y en un una es por con para no se del al como pero más esta este cuando son lo su hay si",
  pt: "o os as que e em um uma é por com para não se do da dos das no na ao como mas mais esta este quando são ou foi",
  it: "il lo la gli le che e di un una è per con non si del della dei nel alla sono come ma più questo questa quando ho se",
  nl: "de het een en van is dat niet met voor op te zijn wordt worden bij als ook maar aan deze dit naar door er we ik kan",
  sv: "och att det är en ett som inte på för med av den till har vi jag om när kan ska eller men från vid detta",
  pl: "i w na nie jest się że do z to o jak po dla przy oraz przez ale lub są może gdy tylko od tego",
  tr: "ve bir bu için ile de da değil olarak daha çok ama gibi olan sonra kadar var ne o şu mi eğer ancak",
  id: "yang dan di ke dari untuk dengan ini itu tidak adalah pada akan atau juga dalam saat bisa ada jika kami saya",
  vi: "và của là không cho với các được trong này có một khi người để những đã thì từ sẽ nếu tôi",
};
const LATIN_LANGUAGES = Object.entries(LATIN_WORDS).map(([language, words]) => ({
  language,
  words: new Set(words.split(" ")),
}));
// Letters that practically settle the language of the word they appear in.
const LATIN_MARKS: ReadonlyArray<readonly [language: string, pattern: RegExp]> = [
  ["vi", /[ăđơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/u],
  ["pl", /[ąćęłńśźż]/u],
  ["tr", /[ğış]/u],
  ["de", /ß/u],
  ["sv", /å/u],
  ["es", /[ñ¿¡]/u],
  ["pt", /[ãõ]/u],
];

const SCRIPTS = [
  ["kana", /[\p{Script=Hiragana}\p{Script=Katakana}]/gu],
  ["han", /\p{Script=Han}/gu],
  ["hangul", /\p{Script=Hangul}/gu],
  ["latin", /\p{Script=Latin}/gu],
  ["cyrillic", /\p{Script=Cyrillic}/gu],
  ["arabic", /\p{Script=Arabic}/gu],
  ["hebrew", /\p{Script=Hebrew}/gu],
  ["devanagari", /\p{Script=Devanagari}/gu],
  ["thai", /\p{Script=Thai}/gu],
  ["greek", /\p{Script=Greek}/gu],
] as const;
type Script = (typeof SCRIPTS)[number][0];

const SCRIPT_OF_LANGUAGE: Readonly<Record<string, ReadonlyArray<Script>>> = {
  ja: ["kana", "han"],
  zh: ["han"],
  ko: ["hangul"],
  ru: ["cyrillic"],
  uk: ["cyrillic"],
  bg: ["cyrillic"],
  ar: ["arabic"],
  fa: ["arabic"],
  he: ["hebrew"],
  hi: ["devanagari"],
  th: ["thai"],
  el: ["greek"],
};
const LANGUAGE_OF_SCRIPT: Partial<Record<Script, string>> = {
  hangul: "ko",
  arabic: "ar",
  hebrew: "he",
  devanagari: "hi",
  thai: "th",
  greek: "el",
};

// Common characters that only one of the two Chinese orthographies writes this way.
const SIMPLIFIED = /[们这个为时说对没还发现问题请应该开关设录码库测试运行错误统线页实]/gu;
const TRADITIONAL = /[們這個為時說對沒還發現問題請應該開關設錄碼庫測試運行錯誤統線頁實]/gu;

function withoutFencedCode(markdown: string): string {
  const kept: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const marker = /^[ \t>]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence === null) {
      if (marker === undefined) kept.push(line);
      else fence = marker;
    } else if (marker !== undefined && marker[0] === fence[0] && marker.length >= fence.length) {
      fence = null;
    }
  }
  return kept.join("\n");
}

/** The words a person reads, without code, tags, link targets, mentions, and references. */
function proseText(markdown: string): string {
  return (
    withoutFencedCode(markdown.slice(0, SCAN_LENGTH))
      .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
      .replace(/`[^`\n]*`/g, " ")
      .replace(/<\/?[A-Za-z][^<>]*>/g, " ")
      .replace(/\]\([^()\s]*(?:\s[^()\n]*)?\)/g, "] ")
      .replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/gi, " ")
      .replace(/(?<![\w@])@[\w/.-]+/g, " ")
      .replace(/:[a-z0-9_+-]+:/g, " ")
      // Paths, file names, identifiers and flags: words of no language.
      .replace(/[\w./\\-]+/g, (word) =>
        /\w[/\\_.]\w/.test(word) || /^--?[a-z]/i.test(word) || /^[a-z]+[A-Z]/.test(word)
          ? " "
          : word,
      )
  );
}

function latinLanguage(prose: string): string | null {
  const words = prose.toLowerCase().match(/[\p{Script=Latin}\p{M}'’]+/gu) ?? [];
  if (words.length === 0) return null;
  const hits = new Map<string, number>();
  const hit = (language: string, count: number) =>
    hits.set(language, (hits.get(language) ?? 0) + count);
  for (const word of words) {
    for (const { language, words: common } of LATIN_LANGUAGES) {
      if (common.has(word)) hit(language, 1);
    }
    for (const [language, pattern] of LATIN_MARKS) {
      if (pattern.test(word)) hit(language, 1.5);
    }
  }
  const [best, second] = [...hits].sort(([, left], [, right]) => right - left);
  if (best === undefined) return null;
  const enough = best[1] >= 2 || best[1] / words.length >= 0.25;
  const ahead = second === undefined || best[1] >= second[1] * 1.3;
  return enough && ahead ? best[0] : null;
}

interface Measured {
  readonly weights: ReadonlyMap<Script, number>;
  readonly total: number;
  readonly prose: string;
}

function measure(markdown: string): Measured {
  const prose = proseText(markdown);
  const weights = new Map<Script, number>();
  let total = 0;
  for (const [script, pattern] of SCRIPTS) {
    const count = prose.match(pattern)?.length ?? 0;
    if (count === 0) continue;
    const weight =
      script === "kana" || script === "han" || script === "hangul" ? count * CJK_WEIGHT : count;
    weights.set(script, weight);
    total += weight;
  }
  return { weights, total, prose };
}

/** Kana marks Japanese however much Han surrounds it; Han alone is Chinese once it is long. */
function measuredLanguage({ weights, prose }: Measured): string | null {
  const weight = (script: Script) => weights.get(script) ?? 0;
  const cjk = weight("kana") + weight("han");
  const groups: ReadonlyArray<readonly [Script, number]> = [
    ["han", cjk],
    ...[...weights].filter(([script]) => script !== "kana" && script !== "han"),
  ];
  const [dominant] = [...groups].sort(([, left], [, right]) => right - left)[0]!;
  if (dominant === "latin") return latinLanguage(prose);
  if (dominant === "cyrillic") return /[іїєґ]/iu.test(prose) ? "uk" : "ru";
  if (dominant !== "han") return LANGUAGE_OF_SCRIPT[dominant] ?? null;
  if (weight("kana") >= cjk * 0.05) return "ja";
  // "修正完了" is a title in either language.
  if (weight("han") < 10 * CJK_WEIGHT) return null;
  const simplified = prose.match(SIMPLIFIED)?.length ?? 0;
  const traditional = prose.match(TRADITIONAL)?.length ?? 0;
  return traditional > simplified ? "zh-TW" : "zh-CN";
}

/** The BCP 47 language most of the prose is in, or null when that is not clear. */
export function detectProseLanguage(markdown: string): string | null {
  const measured = measure(markdown);
  return measured.total < MIN_WEIGHT ? null : measuredLanguage(measured);
}

const primaryLanguage = (tag: string) => tag.toLowerCase().split("-", 1)[0]!;

const isTraditionalChinese = (tag: string) => /^zh\b.*-(?:hant|tw|hk|mo)\b/i.test(tag);

/** Whether a reader of `targetLanguage` can already read `markdown`. */
export function matchProseLanguage(markdown: string, targetLanguage: string): ProseLanguageMatch {
  const measured = measure(markdown);
  if (measured.total === 0) return "none";
  if (measured.total < MIN_WEIGHT) return "unknown";
  const target = primaryLanguage(targetLanguage);
  const targetScripts = SCRIPT_OF_LANGUAGE[target] ?? ["latin"];
  const language = measuredLanguage(measured);
  if (language !== null && primaryLanguage(language) === target) {
    // The other orthography is readable to most, so it is offered but not translated unasked.
    return target === "zh" &&
      isTraditionalChinese(language) !== isTraditionalChinese(targetLanguage)
      ? "unknown"
      : "same";
  }
  if (language === null) {
    const latin = (measured.weights.get("latin") ?? 0) * 2 >= measured.total;
    // Unrecognized Latin text is still not the language of a reader of another script.
    if (!latin || targetScripts.includes("latin")) return "unknown";
  }
  if (targetScripts.includes("latin")) return "other";
  // Without kana, Han says nothing about Japanese.
  const own: ReadonlyArray<Script> =
    target === "ja" && !measured.weights.has("kana") ? [] : targetScripts;
  const readable = own.reduce((sum, script) => sum + (measured.weights.get(script) ?? 0), 0);
  const sharesScript =
    language !== null &&
    SCRIPT_OF_LANGUAGE[primaryLanguage(language)]?.some((script) => own.includes(script));
  if (sharesScript || readable < measured.total * DOUBTFUL_SHARE) return "other";
  return readable < measured.total * READABLE_SHARE ? "unknown" : "same";
}
