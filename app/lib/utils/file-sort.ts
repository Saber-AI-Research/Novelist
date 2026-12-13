import { parseNumberLoose } from './numbering';

export type SortMode =
  | 'custom'
  | 'name-asc'
  | 'name-desc'
  | 'numeric-asc'
  | 'numeric-desc'
  | 'mtime-desc'
  | 'mtime-asc'
  | 'ctime-desc'
  | 'ctime-asc';

export interface SortableEntry {
  name: string;
  is_dir: boolean;
  mtime?: number | null;
  ctime?: number | null;
  /** Project-relative forward-slash path used by `custom` sort mode. */
  relPath?: string;
}

const CJK_ORDINAL_PREFIX = /[第卷章回节篇部集幕季话其]$/u;
const CJK_START_FOLLOW = /^[章回节卷篇部集幕季话、.．:：\s_\-—]/u;
const OPEN_TO_CLOSE_BRACKET: Readonly<Record<string, string>> = {
  '（': '）',
  '(': ')',
  '【': '】',
  '[': ']',
};

function isStructuralChineseNumeral(stem: string, pos: number, end: number): boolean {
  const before = pos > 0 ? stem[pos - 1] : '';
  const after = end < stem.length ? stem[end] : '';

  if (before && CJK_ORDINAL_PREFIX.test(before)) {
    return true;
  }
  if (before && OPEN_TO_CLOSE_BRACKET[before] === after) {
    return true;
  }
  if (pos === 0) {
    return end === stem.length || CJK_START_FOLLOW.test(after);
  }
  return false;
}

/**
 * Extract the leftmost structural number run (Arabic digits or chapter/ordinal
 * Chinese numerals) from the stem. Prose words like "一个人" or "浮生一戏" are
 * intentionally ignored so essays without chapter numbers keep natural title order.
 */
function extractLeftmostNumber(
  name: string,
  stripExtension = true,
): { prefix: string; value: number; suffix: string } | null {
  const stem = stripExtension ? name.replace(/\.[^.]+$/, '') : name;
  const numberRuns = /\d+|[零一二三四五六七八九十百千]+/gu;
  for (const match of stem.matchAll(numberRuns)) {
    const numStr = match[0];
    const pos = match.index ?? 0;
    const end = pos + numStr.length;
    const isArabic = /^\d+$/.test(numStr);
    if (!isArabic && !isStructuralChineseNumeral(stem, pos, end)) {
      continue;
    }
    const value = parseNumberLoose(numStr);
    if (value === null) continue;
    return {
      prefix: stem.slice(0, pos),
      value,
      suffix: stem.slice(end),
    };
  }
  return null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic, engine-independent name comparison: case-insensitive Unicode
 * code-unit order with exact-case tie-breaker. Unlike `localeCompare()`, this
 * never varies between macOS WKWebView (`en-US` ICU) and Android WebView (`zh-CN` ICU).
 */
export function compareName(a: string, b: string): number {
  if (a === b) return 0;
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al !== bl) return compareCodeUnits(al, bl);
  return compareCodeUnits(a, b);
}

function compareNumeric(a: SortableEntry, b: SortableEntry, stripExtension = true): number {
  const an = extractLeftmostNumber(a.name, stripExtension);
  const bn = extractLeftmostNumber(b.name, stripExtension);
  if (an && bn) {
    const pfxCmp = compareName(an.prefix, bn.prefix);
    if (pfxCmp !== 0) return pfxCmp;
    if (an.value !== bn.value) return an.value - bn.value;
    return compareName(an.suffix, bn.suffix) || compareName(a.name, b.name);
  }
  if (an && !bn) return -1;
  if (!an && bn) return 1;
  return compareName(a.name, b.name);
}

function compareCustom(
  a: SortableEntry,
  b: SortableEntry,
  customOrder?: ReadonlyMap<string, number>,
): number {
  if (customOrder && customOrder.size > 0) {
    const rankA = customOrder.get(a.relPath ?? a.name);
    const rankB = customOrder.get(b.relPath ?? b.name);
    if (rankA !== undefined && rankB !== undefined && rankA !== rankB) {
      return rankA - rankB;
    }
    if (rankA !== undefined && rankB === undefined) return -1;
    if (rankA === undefined && rankB !== undefined) return 1;
  }
  return compareNumeric(a, b);
}

export function compareByMode(
  a: SortableEntry,
  b: SortableEntry,
  mode: SortMode,
  customOrder?: ReadonlyMap<string, number>,
): number {
  // Folders always first
  if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;

  switch (mode) {
    case 'custom':
      return compareCustom(a, b, customOrder);
    case 'name-asc':
      return compareName(a.name, b.name);
    case 'name-desc':
      return compareName(b.name, a.name);
    case 'numeric-asc':
      return compareNumeric(a, b);
    case 'numeric-desc':
      return -compareNumeric(a, b);
    case 'mtime-desc':
      return (b.mtime ?? 0) - (a.mtime ?? 0) || compareName(a.name, b.name);
    case 'mtime-asc':
      return (a.mtime ?? 0) - (b.mtime ?? 0) || compareName(a.name, b.name);
    case 'ctime-desc':
      return (b.ctime ?? b.mtime ?? 0) - (a.ctime ?? a.mtime ?? 0) || compareName(a.name, b.name);
    case 'ctime-asc':
      return (a.ctime ?? a.mtime ?? 0) - (b.ctime ?? b.mtime ?? 0) || compareName(a.name, b.name);
  }
}

/**
 * The sidebar's numeric/CJK-aware name order (第二章 < 第十章, Book 2 <
 * Book 10) for display names that are not file names: nothing after the last
 * dot is treated as an extension.
 */
export function compareDisplayNames(a: string, b: string): number {
  return compareNumeric({ name: a, is_dir: true }, { name: b, is_dir: true }, false);
}
