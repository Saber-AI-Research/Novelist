import { describe, it, expect } from 'vitest';
import { parseNumber, formatNumber, type NumberStyle } from '$lib/utils/numbering';

function expectValues(rows: Array<[string, number]>) {
  for (const [text, value] of rows) {
    expect.soft(parseNumber(text)?.value, text).toBe(value);
  }
}

function expectNull(texts: string[]) {
  for (const text of texts) {
    expect.soft(parseNumber(text), JSON.stringify(text)).toBeNull();
  }
}

function expectFormats(style: NumberStyle, rows: Array<[number, string]>) {
  for (const [n, expected] of rows) {
    expect.soft(formatNumber(n, style), `${n} as ${JSON.stringify(style)}`).toBe(expected);
  }
}

describe('Arabic', () => {
  it('parses bare digits and preserves zero-padding width', () => {
    for (const [text, value, width] of [
      ['1', 1, 1],
      ['42', 42, 2],
      ['01', 1, 2],
      ['001', 1, 3],
    ] as const) {
      expect.soft(parseNumber(text), text).toEqual({ value, style: { kind: 'arabic', width } });
    }
  });

  it('formats bare, zero-padded to width, and beyond width without truncating', () => {
    expectFormats({ kind: 'arabic', width: 1 }, [[7, '7']]);
    expectFormats({ kind: 'arabic', width: 2 }, [[7, '07'], [42, '42'], [123, '123']]);
    expectFormats({ kind: 'arabic', width: 3 }, [[7, '007']]);
  });

  it('returns null for non-numbers', () => {
    expectNull(['', 'abc', '-1']);
  });
});

describe('Chinese lower', () => {
  it('parses 一 to 九千九百九十九 with chinese-lower style', () => {
    expectValues([
      // 一 to 十
      ['一', 1], ['五', 5], ['十', 10],
      // 11–19 as 十N
      ['十一', 11], ['十九', 19],
      // N十 (20, 90)
      ['二十', 20], ['九十', 90],
      // N十M (21–99)
      ['二十一', 21], ['九十九', 99],
      // 一百 to 九百九十九
      ['一百', 100], ['一百零一', 101], ['一百二十三', 123], ['九百九十九', 999],
      // 一千 to 九千九百九十九
      ['一千', 1000], ['一千零一', 1001], ['一千零一十', 1010], ['一千零一十二', 1012],
      ['一千零二十三', 1023], ['一千一百', 1100], ['一千一百零一', 1101],
      ['一千二百三十四', 1234], ['九千九百九十九', 9999],
    ]);
    expect(parseNumber('五')?.style).toEqual({ kind: 'chinese-lower' });
  });

  it('formats 1–999', () => {
    expectFormats({ kind: 'chinese-lower' }, [
      [1, '一'], [10, '十'],
      [11, '十一'], [19, '十九'],
      [20, '二十'], [90, '九十'],
      [21, '二十一'], [99, '九十九'],
      [100, '一百'], [101, '一百零一'], [110, '一百一十'], [123, '一百二十三'], [999, '九百九十九'],
    ]);
  });

  it('rejects non-canonical forms but accepts the canonical ones', () => {
    expectNull([
      '十零', // double 零 via 十
      '一百零零', // double 零
      '一百十', // canonical is 一百一十
      '一百十一', // canonical is 一百一十一
      '一百一', // canonical is 一百零一
    ]);
    expectValues([['一百一十', 110], ['一百一十一', 111], ['一百零一', 101]]);
  });
});

describe('Roman', () => {
  it('parses single, additive, subtractive and compound numerals with roman-upper style', () => {
    expectValues([
      ['I', 1], ['V', 5], ['X', 10],
      ['II', 2], ['VIII', 8],
      ['IV', 4], ['IX', 9], ['XL', 40], ['XC', 90], ['CD', 400], ['CM', 900],
      ['XLII', 42], ['MCMXCIV', 1994],
    ]);
    expect(parseNumber('IV')?.style).toEqual({ kind: 'roman-upper' });
  });

  it('rejects mixed case or non-canonical numerals', () => {
    expectNull(['iv', 'IIII']); // IIII: strict, non-canonical
  });

  it('formats subtractive and compound numerals', () => {
    expectFormats({ kind: 'roman-upper' }, [
      [1, 'I'], [4, 'IV'], [9, 'IX'], [40, 'XL'], [90, 'XC'], [400, 'CD'], [900, 'CM'],
      [1994, 'MCMXCIV'],
    ]);
  });
});
