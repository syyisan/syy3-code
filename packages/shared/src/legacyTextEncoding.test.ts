import { describe, expect, it, vi } from "vite-plus/test";

import { createLegacyTextEncodingDetector } from "./legacyTextEncoding.ts";

const guess = (hex: string) => {
  const detector = createLegacyTextEncodingDetector();
  const bytes = Buffer.from(hex, "hex");
  detector.push(bytes);
  const encoding = detector.encoding();
  return [encoding, new TextDecoder(encoding).decode(bytes)];
};

/** `text` in a two-byte encoding, which the platform only decodes. */
const encode = (text: string, encoding: string) => {
  const codes = new Map<string, number[]>();
  const decoder = new TextDecoder(encoding);
  for (let lead = 0x81; lead <= 0xfe; lead++)
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      const char = decoder.decode(new Uint8Array([lead, trail]));
      if (char.length === 1 && !codes.has(char)) codes.set(char, [lead, trail]);
    }
  return new Uint8Array(
    Array.from(text).flatMap((char) =>
      char < "\x80" ? [char.charCodeAt(0)] : (codes.get(char) ?? []),
    ),
  );
};
const detect = (bytes: Uint8Array, chunk = bytes.length) => {
  const detector = createLegacyTextEncodingDetector();
  for (let at = 0; at < bytes.length; at += chunk) detector.push(bytes.subarray(at, at + chunk));
  return detector.encoding();
};

describe("createLegacyTextEncodingDetector", () => {
  const japanese = [
    "氏名,金額,備考",
    "注文番号,顧客名,数量,単価\n1001,山田太郎,3,500",
    "東京都千代田区の会社に請求書を送りました。",
    "ファイルを保存できませんでした。もう一度お試しください。",
  ];
  it.each(["shift_jis", "euc-jp"])("reads Japanese text and tables in %s", (encoding) => {
    for (const text of japanese) {
      const bytes = encode(text, encoding);
      expect(new TextDecoder(encoding).decode(bytes)).toBe(text);
      expect([text, detect(bytes)]).toEqual([text, encoding]);
      expect([text, detect(bytes, 1)]).toEqual([text, encoding]);
    }
  });

  it.each(["shift_jis", "euc-jp"])("reads a list of Japanese names in %s", (encoding) => {
    const names =
      "鈴木智也\n佐藤翔太\n伊藤彩香\n斎藤哲也\n吉田達也\n岡崎綾\n篠原遥\n菅原涼\n五十嵐聡\n辻萌";
    expect(detect(encode(names, encoding))).toBe(encoding);
  });

  it("reads a long Shift_JIS text with many kanji past the lists", () => {
    const text =
      "源氏の君は御簾の傍らに佇み、朧月の翳る庭を眺めて嘆息し、几帳の蔭で琵琶を弾く女房の声に耳を欹てた。";
    // One line of it is not enough to be sure.
    expect(detect(encode(text, "shift_jis"))).toBe("gb18030");
    expect(detect(encode(text.repeat(2), "shift_jis"))).toBe("shift_jis");
  });

  it("reads a bank's Shift_JIS table, whose half-width kana alone would read as Chinese", () => {
    expect(
      guess("8ee688f893fa2c934597762c8e638d820a303331352cccd8bad020d4cfc0debcd6b3bcde2c3130300a"),
    ).toEqual(["shift_jis", "取引日,摘要,残高\n0315,ﾌﾘｺﾐ ﾔﾏﾀﾞｼﾖｳｼﾞ,100\n"]);
  });

  // Every line of a document alone, as a Git diff can hold just one, and the document whole.
  it.each([
    [
      "gb18030",
      [
        "姓名,金额,备注",
        "订单编号,客户名称,数量,单价",
        "上下排列",
        "未提交的更改",
        "请保持关闭",
        "不提供固定的",
        "会议记录与预算说明",
        "我们的产品已经开始在这里销售,请输入你的回答。",
        "克隆仓库失败,请稍后再试。",
      ],
    ],
    [
      "gb18030",
      [
        "個人資料",
        "請輸入檔案名稱",
        "訂單編號,客戶名稱,數量,單價",
        "數值過大",
        "導覽路徑",
        "會議記錄與預算",
      ],
    ],
    [
      "euc-kr",
      [
        "이름,금액,비고",
        "주문번호,고객명,수량,단가",
        "가격을 불러오지 않음",
        "명령의 승인",
        "자동 병합",
        "검색하세요",
        "파일을 저장할 수 없습니다. 다시 시도하세요.",
      ],
    ],
  ])("does not take Chinese or Korean in %s for Japanese", (encoding, lines) => {
    for (const text of [...lines, lines.join("\n")]) {
      const bytes = encode(text, encoding);
      expect(new TextDecoder(encoding).decode(bytes)).toBe(text);
      expect([text, detect(bytes)]).toEqual([text, encoding]);
    }
  });

  it("keeps GB18030 when a text is too short to tell", () => {
    expect(detect(encode("設定", "euc-jp"))).toBe("gb18030");
    expect(detect(encode("ここで使う", "gb18030"))).toBe("gb18030");
  });

  it("reads common Korean words as Korean", () => {
    expect(guess("b9e8c1a4b9f8c8a3")).toEqual(["euc-kr", "배정번호"]);
    expect(guess("bec8b3e7c7cfbcbcbfe4")).toEqual(["euc-kr", "안녕하세요"]);
    expect(guess("b1a6c2fabdc0b4cfb4d9")).toEqual(["euc-kr", "괜찮습니다"]);
    expect(guess("bdb1bdc0b4cfb4d9")).toEqual(["euc-kr", "쉽습니다"]);
  });

  it("keeps Chinese whose bytes are all Hangul in CP949 as Chinese", () => {
    expect(guess("c4e3bac3")).toEqual(["gb18030", "你好"]);
    expect(guess("c4e3bac3c4e3bac3c4e3bac3")).toEqual(["gb18030", "你好你好你好"]);
  });

  it("builds its character sets once, not for every detector", () => {
    createLegacyTextEncodingDetector();
    using sets = vi.spyOn(globalThis, "Set");
    createLegacyTextEncodingDetector();
    expect(sets).not.toHaveBeenCalled();
  });
});
