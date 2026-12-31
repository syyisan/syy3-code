import { describe, expect, it } from "vite-plus/test";

import { detectProseLanguage, matchProseLanguage } from "./proseLanguage.ts";

const EN =
  "This change fixes the crash that happens when you open settings before the server is ready.";
const JA = "サーバーの準備ができる前に設定を開くと落ちる不具合を直しました。";
const ZH = "修复了在服务器准备好之前打开设置时发生的崩溃问题，并添加了测试。";
const KO = "서버가 준비되기 전에 설정을 열면 발생하는 충돌을 수정했습니다.";
const DE =
  "Diese Änderung behebt den Absturz, der auftritt, wenn die Einstellungen geöffnet werden.";

describe("detectProseLanguage", () => {
  it.each([
    [EN, "en"],
    [JA, "ja"],
    [ZH, "zh-CN"],
    ["修復了在伺服器準備好之前打開設定時發生的崩潰問題，並添加了測試。", "zh-TW"],
    [KO, "ko"],
    [DE, "de"],
    ["Ce changement corrige le plantage qui se produit quand on ouvre les paramètres.", "fr"],
    ["Este cambio corrige el fallo que ocurre cuando se abren los ajustes.", "es"],
    ["Esta mudança corrige a falha que ocorre quando não há configurações.", "pt"],
    ["Исправляет сбой при открытии настроек до готовности сервера.", "ru"],
    ["Виправляє збій, який виникає під час відкриття налаштувань.", "uk"],
    ["Thay đổi này sửa lỗi khi mở cài đặt trước khi máy chủ sẵn sàng.", "vi"],
    ["修正完了", null],
    ["LGTM", null],
    ["", null],
  ])("%s", (text, language) => {
    expect(detectProseLanguage(text)).toBe(language);
  });
});

describe("matchProseLanguage", () => {
  it.each([
    ["the reader's own language", JA, "ja", "same"],
    [
      "a regional tag of the same language",
      "Esta mudança corrige a falha que ocorre quando não há nada.",
      "pt-BR",
      "same",
    ],
    ["another script", EN, "ja", "other"],
    ["another language in the same script", DE, "en", "other"],
    ["Chinese for a Japanese reader, though both use Han", ZH, "ja", "other"],
    ["Japanese for a Chinese reader", JA, "zh-CN", "other"],
    ["the other Chinese orthography", ZH, "zh-TW", "unknown"],
    ["Han too short to be sure it is Chinese", "修正完了", "ja", "unknown"],
    ["a few words", "LGTM, thanks!", "ja", "unknown"],
    [
      "an unrecognized Latin language for a Latin reader",
      "Lorem ipsum dolor sit amet consectetur",
      "en",
      "unknown",
    ],
    [
      "an unrecognized Latin language for another reader",
      "Lorem ipsum dolor sit amet consectetur",
      "ja",
      "other",
    ],
    // Japanese engineering prose is full of English terms; it is still Japanese.
    [
      "Japanese full of English terms",
      "ServerSettings の resolve を WebSocket handler から service layer に移して、cache invalidation を 1 か所にまとめました。",
      "ja",
      "same",
    ],
    [
      "English that quotes a little Japanese",
      `${EN} The label 設定 stays as it is, and the rest of the page keeps the English copy for now.`,
      "ja",
      "other",
    ],
    ["bilingual text a reader can already follow", `${JA}\n\n${EN}`, "ja", "same"],
    ["mostly English with a Japanese part", `${JA}\n\n${EN} ${EN}`, "ja", "unknown"],
    ["code only", "```ts\nconst answer = await fetchTheAnswer();\n```", "ja", "none"],
    [
      "links, paths and references only",
      "https://example.com/a #12 `run` src/a/b.ts",
      "ja",
      "none",
    ],
    [
      "prose around code it must not count",
      `${JA}\n\n\`\`\`\n${EN}\n${EN}\n${EN}\n\`\`\``,
      "ja",
      "same",
    ],
  ])("%s", (_name, text, target, expected) => {
    expect(matchProseLanguage(text, target)).toBe(expected);
  });
});
