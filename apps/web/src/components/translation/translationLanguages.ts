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

export const translationLanguageLabel = (language: string, locale: string): string =>
  new Intl.DisplayNames([locale], { type: "language" }).of(language) ?? language;
