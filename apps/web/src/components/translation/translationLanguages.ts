import { detectProseLanguage } from "@t3tools/shared/proseLanguage";

/** Languages the local detection can tell apart, so text already in one is left alone. */
export const TRANSLATION_LANGUAGES: ReadonlyArray<string> = [
  "ar",
  "de",
  "el",
  "en",
  "es",
  "fr",
  "he",
  "hi",
  "id",
  "it",
  "ja",
  "ko",
  "nl",
  "pl",
  "pt-BR",
  "ru",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
  "zh-Hans",
  "zh-Hant",
];

/** The language to read in: the setting, or the interface's own. */
export const readingLanguage = (setting: string | null, locale: string): string =>
  setting ?? (locale === "zh" ? "zh-Hans" : locale);

const TRANSLATION_LANGUAGE_OF_DETECTED: Readonly<Record<string, string>> = {
  pt: "pt-BR",
  "zh-CN": "zh-Hans",
  "zh-TW": "zh-Hant",
};

/** The offered language that prose in `markdown` is answered in, or null when that is not clear. */
export function writtenLanguage(markdown: string): string | null {
  const detected = detectProseLanguage(markdown);
  return detected === null ? null : (TRANSLATION_LANGUAGE_OF_DETECTED[detected] ?? detected);
}

export const translationLanguageLabel = (language: string, locale: string): string =>
  new Intl.DisplayNames([locale], { type: "language" }).of(language) ?? language;
