import { describe, it, expect } from "vitest";
import { countWords } from "$lib/utils/wordcount";

function expectCounts(rows: Array<[string, number]>) {
  for (const [text, expected] of rows) {
    expect.soft(countWords(text), JSON.stringify(text)).toBe(expected);
  }
}

describe("countWords", () => {
  it("returns 0 for empty and whitespace-only text", () => {
    expectCounts([
      ["", 0],
      ["   \n\t  ", 0],
      // ideographic space U+3000 paragraph indent
      ["　　", 0],
    ]);
  });

  it("splits Latin words on any whitespace", () => {
    expectCounts([
      ["a", 1],
      ["hello", 1],
      ["well-known", 1],
      ["hello world foo bar", 4],
      ["  hello   world  ", 2],
      ["hello\nworld\nfoo", 3],
      ["hello\tworld", 2],
      ["hello　world", 2],
      ["chapter 1 section 2", 4],
      // accented Latin is non-ASCII BMP but not CJK
      ["café résumé", 2],
      ["# Chapter One", 3],
      ["The quick brown fox **jumps** over the lazy dog.", 9],
      // "#" + "Title" + "First paragraph here." + "Second paragraph here." = 8
      ["# Title\n\nFirst paragraph here.\n\nSecond paragraph here.", 8],
    ]);
  });

  it("counts each CJK character, kana, and fullwidth punctuation mark as one word", () => {
    expectCounts([
      ["字", 1],
      ["你好世界", 4],
      ["東京都", 3],
      // fullwidth chars are in the CJK regex range
      ["，。！", 3],
      // 14 CJK chars + 2 punctuation (，。)
      ["落霞与孤鹜齐飞，秋水共长天一色。", 16],
      // 7 ideographs + 。; the two U+3000 indent spaces add nothing
      ["　　落霞与孤鹜齐飞。", 8],
      // kana count like ideographs instead of merging a run into one word
      ["ひらがな", 4],
      ["カタカナ", 4],
      ["日本語のテキスト", 8],
      ["ㇰㇱ", 2],
    ]);
  });

  it("counts mixed CJK and Latin runs separately", () => {
    expectCounts([
      // "Hello" (1) + "你好" (2) + "World" (1) + "世界" (2)
      ["Hello 你好 World 世界", 6],
      // 2 CJK + "hello" + "world" once the CJK run is removed
      ["hello你好world", 4],
    ]);
  });

  it("counts supplementary-plane CJK (Extension B..G surrogate pairs) as one word each", () => {
    expectCounts([
      // U+20000 CJK Unified Ideographs Extension B — surrogate pair D840 DC00
      ["𠀀", 1],
      // "hi" + U+20000 + "x"
      ["hi𠀀x", 3],
      // U+20000 + U+2A700 + U+2B740
      ["𠀀𪜀𫝀", 3],
    ]);
  });

  it("treats non-CJK surrogates as Latin-word characters", () => {
    expectCounts([
      // U+1F600 emoji is in no CJK range; the whole run reads as one word
      ["hi😀there", 1],
      // broken UTF-16: a lone high surrogate must not crash or count as CJK
      ["a\uD800b", 1],
    ]);
  });
});
