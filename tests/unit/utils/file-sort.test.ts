import { describe, it, expect } from 'vitest';
import { compareByMode, type SortMode } from '$lib/utils/file-sort';
import sharedCasesRaw from '../../fixtures/file-sort-cases.json?raw';

interface F { name: string; is_dir: boolean; mtime?: number; ctime?: number; relPath?: string; }

const sortNames = (files: F[], mode: SortMode, customOrder?: ReadonlyMap<string, number>): string[] =>
  [...files].sort((a, b) => compareByMode(a, b, mode, customOrder)).map(f => f.name);

const files = (...names: string[]): F[] => names.map(name => ({ name, is_dir: false }));

function expectSorts(rows: Array<[string, F[], SortMode, string[]]>) {
  for (const [label, input, mode, expected] of rows) {
    expect.soft(sortNames(input, mode), `${mode}: ${label}`).toEqual(expected);
  }
}

describe('compareByMode', () => {
  it('sorts names case-insensitively, reversed for name-desc', () => {
    expectSorts([
      ['case-insensitive lex order', files('Banana', 'apple'), 'name-asc', ['apple', 'Banana']],
      ['reverses lex order', files('a', 'b'), 'name-desc', ['b', 'a']],
    ]);
  });

  it('puts folders first within the same mode', () => {
    expectSorts([
      ['name', [{ name: 'a.md', is_dir: false }, { name: 'z', is_dir: true }], 'name-asc', ['z', 'a.md']],
      ['numeric', [{ name: '1.md', is_dir: false }, { name: 'aaa', is_dir: true }], 'numeric-asc', ['aaa', '1.md']],
    ]);
  });

  it('orders CJK and Arabic chapter numbers numerically', () => {
    expectSorts([
      ['chinese chapters',
        files('第十一章.md', '第九章.md', '第十章.md', '第二章.md', '第一章.md'), 'numeric-asc',
        ['第一章.md', '第二章.md', '第九章.md', '第十章.md', '第十一章.md']],
      // extracts the leftmost CJK numeral run instead of parsing the whole Chinese stem
      ['leftmost CJK numeral run',
        files('第十章终稿.md', '第二章终稿.md', '第一章终稿.md'), 'numeric-asc',
        ['第一章终稿.md', '第二章终稿.md', '第十章终稿.md']],
      ['arabic prefixes',
        files('10-finale.md', '2-rising.md', '1-intro.md'), 'numeric-asc',
        ['1-intro.md', '2-rising.md', '10-finale.md']],
      ['reversed for numeric-desc',
        files('第一章.md', '第十章.md', '第二章.md'), 'numeric-desc',
        ['第十章.md', '第二章.md', '第一章.md']],
      ['千-level chapters',
        files('第一千零一章.md', '第九百九十九章.md', '第一百零二章.md', '第十章.md'), 'numeric-asc',
        ['第十章.md', '第一百零二章.md', '第九百九十九章.md', '第一千零一章.md']],
      ['parenthesized/ordinal CJK suffixes',
        files('西楚双璧（十）.litstudy', '西楚双璧（二）.litstudy', '西楚双璧（一）.litstudy'), 'numeric-asc',
        ['西楚双璧（一）.litstudy', '西楚双璧（二）.litstudy', '西楚双璧（十）.litstudy']],
    ]);
  });

  it('sorts non-numeric names after numbered ones, alphabetically, without misreading incidental CJK numerals', () => {
    expectSorts([
      ['non-numeric after numbered',
        files('notes.md', '1-intro.md', 'appendix.md'), 'numeric-asc',
        ['1-intro.md', 'appendix.md', 'notes.md']],
      ['prose titles containing CJK numerals',
        files('我一个人的房间.md', '「浮生一戏」.md', '古怪又善良.md', '第一章.md'), 'numeric-asc',
        ['第一章.md', '「浮生一戏」.md', '古怪又善良.md', '我一个人的房间.md']],
    ]);
  });

  it('orders by modification or creation time, falling back to mtime and breaking ties by name', () => {
    expectSorts([
      ['newest first',
        [{ name: 'old', is_dir: false, mtime: 100 }, { name: 'new', is_dir: false, mtime: 200 }], 'mtime-desc',
        ['new', 'old']],
      ['most recently created first',
        [{ name: 'old', is_dir: false, ctime: 100, mtime: 500 }, { name: 'new', is_dir: false, ctime: 200, mtime: 300 }], 'ctime-desc',
        ['new', 'old']],
      ['oldest creation date first',
        [{ name: 'new', is_dir: false, ctime: 200 }, { name: 'old', is_dir: false, ctime: 100 }], 'ctime-asc',
        ['old', 'new']],
      ['falls back to mtime when ctime is missing on the filesystem',
        [{ name: 'mtime-only-old', is_dir: false, mtime: 100 }, { name: 'mtime-only-new', is_dir: false, mtime: 200 }], 'ctime-desc',
        ['mtime-only-new', 'mtime-only-old']],
      ['equal mtime ties break by name instead of OS readdir order',
        [{ name: 'b.md', is_dir: false, mtime: 100 }, { name: 'a.md', is_dir: false, mtime: 100 }], 'mtime-desc',
        ['a.md', 'b.md']],
    ]);
  });

  it('orders by custom map with unranked files appended in numeric order', () => {
    const order = new Map<string, number>([
      ['大纲/总纲.md', 0],
      ['大纲/爽点规划.md', 1],
    ]);
    expect(sortNames(
      [
        { name: '新增笔记.md', relPath: '大纲/新增笔记.md', is_dir: false },
        { name: '爽点规划.md', relPath: '大纲/爽点规划.md', is_dir: false },
        { name: '总纲.md', relPath: '大纲/总纲.md', is_dir: false },
        { name: '子目录', relPath: '大纲/子目录', is_dir: true },
      ],
      'custom',
      order
    )).toEqual(['子目录', '总纲.md', '爽点规划.md', '新增笔记.md']);
  });
});

// Shared with the Rust port (`core/src/services/file_sort.rs`), which the
// MCP project overview uses to list documents in sidebar order.

interface SharedCase {
  label: string;
  mode: SortMode;
  customOrder?: string[];
  entries: Array<{ name: string; is_dir?: boolean; mtime?: number; ctime?: number; relPath?: string }>;
  expected: string[];
}

describe('compareByMode shared fixture table', () => {
  it('matches the Rust implementation case by case', () => {
    const cases = JSON.parse(sharedCasesRaw) as SharedCase[];
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const c of cases) {
      const order = new Map<string, number>();
      (c.customOrder ?? []).forEach((path, index) => { if (!order.has(path)) order.set(path, index); });
      const input: F[] = c.entries.map((e) => ({ ...e, is_dir: e.is_dir ?? false }));
      expect.soft(sortNames(input, c.mode, order), c.label).toEqual(c.expected);
    }
  });
});
