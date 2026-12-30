/**
 * Whether the Watch can draw a piece of text.
 *
 * Mirrors firmware/vibecoding-stopwatch/scripts/generate_vibecoding_cjk_font.mjs:
 * the device CJK face is GB2312 level 1 (leads 0xB0-0xD7, the 3755 common
 * characters) plus a fixed set of CJK punctuation, falling back to Montserrat
 * for printable ASCII. Anything else renders as an empty box - acceptable in a
 * task title, not in a question the wearer is about to answer.
 */
const WATCH_CJK_PUNCTUATION = "，。！？：；、“”‘’（）《》【】—…·";

let cjkGlyphs: ReadonlySet<string> | null = null;

function watchCjkGlyphs(): ReadonlySet<string> {
  if (cjkGlyphs) return cjkGlyphs;
  const decoder = new TextDecoder("gb18030", { fatal: true });
  const glyphs = new Set<string>(WATCH_CJK_PUNCTUATION);
  for (let lead = 0xb0; lead <= 0xd7; lead += 1) {
    for (let trail = 0xa1; trail <= 0xfe; trail += 1) {
      try {
        for (const character of decoder.decode(Uint8Array.of(lead, trail))) {
          const codepoint = character.codePointAt(0)!;
          if (codepoint >= 0x4e00 && codepoint <= 0x9fff) glyphs.add(character);
        }
      } catch {
        // Undefined GB2312 cells are skipped, exactly as the font generator does.
      }
    }
  }
  cjkGlyphs = glyphs;
  return glyphs;
}

export function watchCanRender(text: string): boolean {
  const glyphs = watchCjkGlyphs();
  for (const character of text) {
    const codepoint = character.codePointAt(0)!;
    if (codepoint >= 0x20 && codepoint <= 0x7e) continue;
    if (!glyphs.has(character)) return false;
  }
  return true;
}

/** Common symbols the device has no glyph for, spelled with ones it has. */
const WATCH_SUBSTITUTES: Readonly<Record<string, string>> = {
  "→": "->", "←": "<-", "⇒": "=>", "↔": "<->", "≥": ">=", "≤": "<=", "≠": "!=", "≈": "~",
  "×": "x", "÷": "/", "±": "+/-", "～": "~", "〜": "~", "–": "-", "−": "-", "•": "·", "●": "·",
  "✓": "v", "✔": "v", "✗": "x", "✘": "x", "「": "“", "」": "”", "『": "“", "』": "”",
  "〈": "《", "〉": "》", "｜": "|", "／": "/", "＋": "+", "＝": "=", "＜": "<", "＞": ">",
  "％": "%", "＃": "#", "＆": "&", "＊": "*", "＠": "@", "　": " ", "\u00a0": " ",
};

export interface WatchDisplayText {
  readonly text: string;
  /** Characters that could not be shown and became "?". */
  readonly missing: number;
  readonly total: number;
}

/**
 * Text as the Watch will draw it: full-width ASCII and common symbols are
 * respelled, emoji and other pictographs are dropped, and anything else the
 * font lacks (rare CJK, other scripts) becomes "?". The caller decides whether
 * the loss is small enough to still let the wearer act on it.
 */
export function watchDisplayText(text: string): WatchDisplayText {
  const glyphs = watchCjkGlyphs();
  let out = "";
  let missing = 0;
  let total = 0;
  for (const character of text) {
    const codepoint = character.codePointAt(0)!;
    if (codepoint >= 0x20 && codepoint <= 0x7e) { out += character; total += 1; continue; }
    if (glyphs.has(character)) { out += character; total += 1; continue; }
    const substitute = WATCH_SUBSTITUTES[character]
      ?? (codepoint >= 0xff01 && codepoint <= 0xff5e ? String.fromCodePoint(codepoint - 0xfee0) : undefined);
    if (substitute !== undefined) { out += substitute; total += 1; continue; }
    // Emoji, variation selectors and joiners carry no answer meaning.
    if (/\p{Extended_Pictographic}|\p{Mark}|[\u200b-\u200f\ufe00-\ufe0f]/u.test(character)) continue;
    out += "?";
    missing += 1;
    total += 1;
  }
  return { text: out, missing, total };
}

export const watchFontTest = { glyphCount: (): number => watchCjkGlyphs().size };
