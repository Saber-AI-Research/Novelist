import { describe, it, expect } from 'vitest';
import { sanitizeFilenameStem } from '$lib/utils/filename';

describe('sanitizeFilenameStem', () => {
  it('normalizes typed or H1-derived text into a filesystem-safe stem', () => {
    for (const [input, expected] of [
      // ordinary text passes through
      ['开篇', '开篇'],
      ['Hello World', 'Hello World'],
      // leading hash and whitespace from H1 carry-over
      ['#  开篇', '开篇'],
      ['# 开篇 #', '开篇'],
      // .md extension the user typed
      ['foo.md', 'foo'],
      ['foo.markdown', 'foo'],
      // forbidden filesystem chars become -, repeated dashes collapse
      ['a/b\\c:d*e?f"g<h>i|j', 'a-b-c-d-e-f-g-h-i-j'],
      ['a///b', 'a-b'],
      // whitespace-only
      ['   ', ''],
      ['', ''],
    ]) {
      expect.soft(sanitizeFilenameStem(input), JSON.stringify(input)).toBe(expected);
    }
  });
  it('trims length to 80 chars (UTF-8 aware)', () => {
    const long = '字'.repeat(100);
    expect(sanitizeFilenameStem(long).length).toBe(80);
  });
  it('prefixes underscore to leading dot', () => {
    expect(sanitizeFilenameStem('.hidden')).toBe('_.hidden');
  });
});
