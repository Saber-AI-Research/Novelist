export type NumberStyle =
  | { kind: 'arabic'; width: number }
  | { kind: 'chinese-lower' }
  | { kind: 'roman-upper' };

export interface ParsedNumber {
  value: number;
  style: NumberStyle;
}

export function parseNumber(s: string): ParsedNumber | null {
  if (/^\d+$/.test(s)) {
    return { value: parseInt(s, 10), style: { kind: 'arabic', width: s.length } };
  }
  const cnLower = parseChineseLower(s);
  if (cnLower !== null) return { value: cnLower, style: { kind: 'chinese-lower' } };
  const roman = parseRoman(s);
  if (roman !== null) return { value: roman, style: { kind: 'roman-upper' } };
  return null;
}

/**
 * Looser parser used for sidebar chapter sorting so colloquial forms such as
 * "一百十" (110) or "一千零十二" (1012) still order numerically alongside
 * canonical forms.
 */
export function parseNumberLoose(s: string): number | null {
  if (/^\d+$/.test(s)) {
    return parseInt(s, 10);
  }
  const cn = parseChineseLowerForSort(s);
  if (cn !== null) return cn;
  return parseRoman(s);
}

export function formatNumber(value: number, style: NumberStyle): string {
  switch (style.kind) {
    case 'arabic':
      return String(value).padStart(style.width, '0');
    case 'chinese-lower':
      return formatChineseLower(value);
    case 'roman-upper':
      return formatRoman(value);
    default: {
      // Exhaustiveness guard: adding a new NumberStyle variant without a case here
      // becomes a compile error instead of a runtime throw.
      const _exhaustive: never = style;
      throw new Error(`formatNumber: unsupported style ${JSON.stringify(_exhaustive)}`);
    }
  }
}

const CN_LOWER_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;
const CN_LOWER_DIGIT_MAP = new Map<string, number>(
  CN_LOWER_DIGITS.map((c, i) => [c, i])
);

function parseChineseLower(s: string): number | null {
  const v = parseChineseLowerLoose(s);
  if (v === null) return null;
  try {
    if (formatChineseLower(v) !== s) return null;
  } catch {
    return null;
  }
  return v;
}

function parseChineseLowerForSort(s: string): number | null {
  if (s.length === 0) return null;
  if (s === '零') return 0;
  return parseChineseLowerLoose(s);
}

function parseChineseLowerLoose(s: string): number | null {
  if (s.length === 0) return null;
  // Single digit
  if (s.length === 1) {
    if (s === '十') return 10;
    const d = CN_LOWER_DIGIT_MAP.get(s);
    return d === undefined || d === 0 ? null : d;
  }
  // X千 [...] (1000–9999)
  const qianIdx = s.indexOf('千');
  if (qianIdx > 0) {
    if (qianIdx !== 1) return null;
    const thousands = CN_LOWER_DIGIT_MAP.get(s[0]);
    if (thousands === undefined || thousands === 0) return null;
    const rest = s.slice(qianIdx + 1);
    if (rest.length === 0) return thousands * 1000;
    if (rest.startsWith('零')) {
      const afterZero = rest.slice(1);
      if (afterZero.length === 0 || afterZero.startsWith('零') || afterZero.includes('百')) {
        return null;
      }
      const sub = parseChineseLowerLoose(afterZero);
      if (sub === null || sub >= 100) return null;
      return thousands * 1000 + sub;
    }
    if (!rest.includes('百')) return null;
    const sub = parseChineseLowerLoose(rest);
    if (sub === null || sub >= 1000) return null;
    return thousands * 1000 + sub;
  }
  // 十X (11–19)
  if (s.startsWith('十') && s.length === 2) {
    const d = CN_LOWER_DIGIT_MAP.get(s[1]);
    return d === undefined || d === 0 ? null : 10 + d;
  }
  // X十 or X十Y (20–99)
  const shiIdx = s.indexOf('十');
  if (shiIdx > 0 && !s.includes('百')) {
    const tens = CN_LOWER_DIGIT_MAP.get(s[shiIdx - 1]);
    if (tens === undefined || tens === 0) return null;
    if (s.length === shiIdx + 1) return tens * 10;
    if (s.length === shiIdx + 2) {
      const ones = CN_LOWER_DIGIT_MAP.get(s[shiIdx + 1]);
      if (ones === undefined || ones === 0) return null;
      return tens * 10 + ones;
    }
    return null;
  }
  // X百 [零Y | Y十 | Y十Z]
  const baiIdx = s.indexOf('百');
  if (baiIdx > 0) {
    if (baiIdx !== 1) return null;
    const hundreds = CN_LOWER_DIGIT_MAP.get(s[0]);
    if (hundreds === undefined || hundreds === 0) return null;
    const rest = s.slice(baiIdx + 1);
    if (rest.length === 0) return hundreds * 100;
    // 零Y: 一百零三
    if (rest.startsWith('零') && rest.length === 2) {
      const ones = CN_LOWER_DIGIT_MAP.get(rest[1]);
      if (ones === undefined || ones === 0) return null;
      return hundreds * 100 + ones;
    }
    // Y十 or Y十Z
    const sub = parseChineseLowerLoose(rest);
    if (sub === null || sub >= 100) return null;
    return hundreds * 100 + sub;
  }
  return null;
}

function formatChineseLower(n: number): string {
  if (n < 1 || n > 9999) throw new Error(`formatChineseLower: out of range ${n}`);
  if (n >= 1000) {
    const thousands = Math.floor(n / 1000);
    const rest = n % 1000;
    const head = CN_LOWER_DIGITS[thousands] + '千';
    if (rest === 0) return head;
    if (rest < 10) return head + '零' + CN_LOWER_DIGITS[rest];
    if (rest < 20) {
      const ones = rest - 10;
      return head + '零一十' + (ones === 0 ? '' : CN_LOWER_DIGITS[ones]);
    }
    if (rest < 100) return head + '零' + formatChineseLower(rest);
    return head + formatChineseLower(rest);
  }
  if (n < 10) return CN_LOWER_DIGITS[n];
  if (n === 10) return '十';
  if (n < 20) return '十' + CN_LOWER_DIGITS[n - 10];
  if (n < 100) {
    const tens = Math.floor(n / 10);
    const ones = n % 10;
    return CN_LOWER_DIGITS[tens] + '十' + (ones === 0 ? '' : CN_LOWER_DIGITS[ones]);
  }
  // 100–999
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  if (rest === 0) return CN_LOWER_DIGITS[hundreds] + '百';
  if (rest < 10) return CN_LOWER_DIGITS[hundreds] + '百零' + CN_LOWER_DIGITS[rest];
  // Inside a hundreds context, 10–19 must be written as 一十 / 一十X (not bare 十 / 十X)
  if (rest < 20) {
    const ones = rest - 10;
    return CN_LOWER_DIGITS[hundreds] + '百一十' + (ones === 0 ? '' : CN_LOWER_DIGITS[ones]);
  }
  return CN_LOWER_DIGITS[hundreds] + '百' + formatChineseLower(rest);
}

const ROMAN_PAIRS: Array<[number, string]> = [
  [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'],
  [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'],
  [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
];

function parseRoman(s: string): number | null {
  if (!/^[IVXLCDM]+$/.test(s)) return null;
  let i = 0;
  let total = 0;
  for (const [v, sym] of ROMAN_PAIRS) {
    while (s.startsWith(sym, i)) {
      total += v;
      i += sym.length;
    }
  }
  if (i !== s.length) return null;
  // Round-trip check: rejects non-canonical forms like "IIII"
  if (formatRoman(total) !== s) return null;
  return total;
}

function formatRoman(n: number): string {
  if (n < 1 || n > 3999) throw new Error(`formatRoman: out of range ${n}`);
  let out = '';
  let rem = n;
  for (const [v, sym] of ROMAN_PAIRS) {
    while (rem >= v) {
      out += sym;
      rem -= v;
    }
  }
  return out;
}
