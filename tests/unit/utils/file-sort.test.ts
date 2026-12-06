import { describe, it, expect } from 'vitest';
import { compareByMode, type SortMode } from '$lib/utils/file-sort';

interface F { name: string; is_dir: boolean; mtime?: number; ctime?: number; relPath?: string; }

const sortNames = (files: F[], mode: SortMode, customOrder?: ReadonlyMap<string, number>): string[] =>
  [...files].sort((a, b) => compareByMode(a, b, mode, customOrder)).map(f => f.name);

describe('compareByMode — name-asc', () => {
  it('case-insensitive lex order', () => {
    expect(sortNames(
      [{ name: 'Banana', is_dir: false }, { name: 'apple', is_dir: false }],
      'name-asc'
    )).toEqual(['apple', 'Banana']);
  });
  it('folders first within same mode', () => {
    expect(sortNames(
      [{ name: 'a.md', is_dir: false }, { name: 'z', is_dir: true }],
      'name-asc'
    )).toEqual(['z', 'a.md']);
  });
});

describe('compareByMode — name-desc', () => {
  it('reverses lex order', () => {
    expect(sortNames(
      [{ name: 'a', is_dir: false }, { name: 'b', is_dir: false }],
      'name-desc'
    )).toEqual(['b', 'a']);
  });
});

describe('compareByMode — numeric-asc', () => {
  it('orders chinese chapters numerically', () => {
    expect(sortNames(
      [
        { name: '第十一章.md', is_dir: false },
        { name: '第九章.md', is_dir: false },
        { name: '第十章.md', is_dir: false },
        { name: '第二章.md', is_dir: false },
        { name: '第一章.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['第一章.md', '第二章.md', '第九章.md', '第十章.md', '第十一章.md']);
  });
  it('extracts the leftmost CJK numeral run instead of parsing the whole Chinese stem', () => {
    expect(sortNames(
      [
        { name: '第十章终稿.md', is_dir: false },
        { name: '第二章终稿.md', is_dir: false },
        { name: '第一章终稿.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['第一章终稿.md', '第二章终稿.md', '第十章终稿.md']);
  });
  it('orders arabic prefixes numerically', () => {
    expect(sortNames(
      [
        { name: '10-finale.md', is_dir: false },
        { name: '2-rising.md', is_dir: false },
        { name: '1-intro.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['1-intro.md', '2-rising.md', '10-finale.md']);
  });
  it('non-numeric files sort after numbered, alphabetically', () => {
    expect(sortNames(
      [
        { name: 'notes.md', is_dir: false },
        { name: '1-intro.md', is_dir: false },
        { name: 'appendix.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['1-intro.md', 'appendix.md', 'notes.md']);
  });
  it('folders still first', () => {
    expect(sortNames(
      [{ name: '1.md', is_dir: false }, { name: 'aaa', is_dir: true }],
      'numeric-asc'
    )).toEqual(['aaa', '1.md']);
  });
});

describe('compareByMode — numeric-desc', () => {
  it('reverses numeric order', () => {
    expect(sortNames(
      [
        { name: '第一章.md', is_dir: false },
        { name: '第十章.md', is_dir: false },
        { name: '第二章.md', is_dir: false },
      ],
      'numeric-desc'
    )).toEqual(['第十章.md', '第二章.md', '第一章.md']);
  });
});

describe('compareByMode — mtime-desc', () => {
  it('newest first', () => {
    expect(sortNames(
      [
        { name: 'old', is_dir: false, mtime: 100 },
        { name: 'new', is_dir: false, mtime: 200 },
      ],
      'mtime-desc'
    )).toEqual(['new', 'old']);
  });
});

describe('compareByMode — ctime', () => {
  it('ctime-desc puts the most recently created file first', () => {
    expect(sortNames(
      [
        { name: 'old', is_dir: false, ctime: 100, mtime: 500 },
        { name: 'new', is_dir: false, ctime: 200, mtime: 300 },
      ],
      'ctime-desc'
    )).toEqual(['new', 'old']);
  });
  it('ctime-asc puts the oldest creation date first', () => {
    expect(sortNames(
      [
        { name: 'new', is_dir: false, ctime: 200 },
        { name: 'old', is_dir: false, ctime: 100 },
      ],
      'ctime-asc'
    )).toEqual(['old', 'new']);
  });
  it('falls back to mtime when ctime is missing on the filesystem', () => {
    expect(sortNames(
      [
        { name: 'mtime-only-old', is_dir: false, mtime: 100 },
        { name: 'mtime-only-new', is_dir: false, mtime: 200 },
      ],
      'ctime-desc'
    )).toEqual(['mtime-only-new', 'mtime-only-old']);
  });
  it('breaks equal mtime/ctime ties deterministically by name instead of OS readdir order', () => {
    expect(sortNames(
      [
        { name: 'b.md', is_dir: false, mtime: 100 },
        { name: 'a.md', is_dir: false, mtime: 100 },
      ],
      'mtime-desc'
    )).toEqual(['a.md', 'b.md']);
  });
});

describe('compareByMode — CJK chapter semantics & custom order', () => {
  it('supports 千-level chapters and parenthesized/ordinal CJK suffixes', () => {
    expect(sortNames(
      [
        { name: '第一千零一章.md', is_dir: false },
        { name: '第九百九十九章.md', is_dir: false },
        { name: '第一百零二章.md', is_dir: false },
        { name: '第十章.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['第十章.md', '第一百零二章.md', '第九百九十九章.md', '第一千零一章.md']);

    expect(sortNames(
      [
        { name: '西楚双璧（十）.litstudy', is_dir: false },
        { name: '西楚双璧（二）.litstudy', is_dir: false },
        { name: '西楚双璧（一）.litstudy', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['西楚双璧（一）.litstudy', '西楚双璧（二）.litstudy', '西楚双璧（十）.litstudy']);
  });

  it('does not misclassify prose titles containing incidental CJK numerals as numbered chapters', () => {
    expect(sortNames(
      [
        { name: '我一个人的房间.md', is_dir: false },
        { name: '「浮生一戏」.md', is_dir: false },
        { name: '古怪又善良.md', is_dir: false },
        { name: '第一章.md', is_dir: false },
      ],
      'numeric-asc'
    )).toEqual(['第一章.md', '「浮生一戏」.md', '古怪又善良.md', '我一个人的房间.md']);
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
