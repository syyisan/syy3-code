import { gtFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";
import fr from "./translations/fr.json";
import ru from "./translations/ru.json";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["de-DE"], "en", "en"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });
});

describe("ru catalog", () => {
  it.each([
    [
      1,
      "Промпт восстановлен или удалён до сохранения 1 изображения. Прикрепите его снова, если оно ещё нужно.",
    ],
    [
      21,
      "Промпт восстановлен или удалён до сохранения 21 изображения. Прикрепите их снова, если они ещё нужны.",
    ],
  ])("asks to reattach the stash images that did not save (%i)", (count, expected) => {
    expect(gtFallback(ru["7a4f60ec9438cac3"], { count, $locale: "ru" })).toBe(expected);
  });

  it.each([
    [1, "Остановите его, чтобы освободить процесс."],
    [21, "Остановите их, чтобы освободить процесс."],
  ])("asks to stop every thread that shares an agent process (%i)", (others, expected) => {
    expect(gtFallback(ru["5b660a378c56cc91"], { others, $locale: "ru" })).toContain(expected);
  });
});

describe("fr catalog", () => {
  it.each([
    [1, "Échantillonnage à intervalles de 1 seconde"],
    [5, "Échantillonnage toutes les 5 secondes"],
  ])("names a sampling interval of %i seconds", (count, expected) => {
    expect(gtFallback(fr["4a3d538e12caed70"], { count, seconds: count, $locale: "fr" })).toBe(
      expected,
    );
  });
});
