// Word stores Symbol glyphs as U+F000 plus the font byte. Blank entries are glyph pieces.
// https://www.unicode.org/Public/MAPPINGS/VENDORS/ADOBE/symbol.txt
const RTF_SYMBOL_ROWS = [
  " !∀#∃%&∋()∗+,−./",
  "0123456789:;<=>?",
  "≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟ",
  "ΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_",
  " αβχδεφγηιϕκλμνο",
  "πθρστυϖωξψζ{|}∼",
  "",
  "",
  "€ϒ′≤⁄∞ƒ♣♦♥♠↔←↑→↓",
  "°±″≥×∝∂•÷≠≡≈…  ↵",
  "ℵℑℜ℘⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉",
  "∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓",
  "◊〈®©™∑",
  " 〉∫⌠ ⌡",
];

// The Symbol font's symbol for U+F020 to U+F0FF, or undefined for glyph pieces and other characters.
function symbolGlyph(code: number) {
  if (code < 0xf020 || code > 0xf0ff) return;
  const glyph = RTF_SYMBOL_ROWS[(code >> 4) - 0xf02]?.[code & 15];
  return glyph === " " && code !== 0xf020 ? undefined : glyph;
}

// Word saves Insert > Symbol as `SYMBOL 97 \\f "Symbol"` with a result that holds only its font.
// Any other control word there may write or hide the character, so such a field is left alone.
const RTF_SYMBOL_FIELD = /^ *SYMBOL +(\d+) +\\\\f *"Symbol"[^{}]*\}\{\\fldrslt ?(?:\\fs?\d+ ?)*\}/i;

// Given the offset after a \fldinst word, the character its field shows when the result has none.
export function rtfSymbolField(source: string, instruction: number) {
  // Word wraps long lines inside the field code.
  const field = source.slice(instruction, instruction + 256).replaceAll(/[\r\n]/g, "");
  const code = RTF_SYMBOL_FIELD.exec(field)?.[1];
  return code === undefined ? undefined : symbolGlyph(0xf000 + Number(code));
}

export interface RtfCharacterStyle {
  basedOn?: number;
  // null caches a chain with no setting. An explicit false overrides the enclosing style.
  hiddenText?: boolean | null;
  deleted?: boolean | null;
}

// Caches the answer on every style it walks, so a document pays for each \sbasedon chain once.
export function rtfStyleFlag(
  styles: Map<number, RtfCharacterStyle>,
  id: number,
  flag: "hiddenText" | "deleted",
): boolean | null {
  let style = styles.get(id);
  if (!style || style[flag] !== undefined) return style?.[flag] ?? null;
  const visited = new Set<RtfCharacterStyle>();
  while (style && style[flag] === undefined && !visited.has(style)) {
    visited.add(style);
    style = style.basedOn === undefined ? undefined : styles.get(style.basedOn);
  }
  const value = style?.[flag] ?? null;
  for (const entry of visited) entry[flag] = value;
  return value;
}
