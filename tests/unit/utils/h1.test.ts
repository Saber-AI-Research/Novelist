import { describe, it, expect } from 'vitest';
import { extractFirstH1 } from '$lib/utils/h1';

describe('extractFirstH1', () => {
  it('extracts and trims the first ATX H1', () => {
    for (const [md, expected] of [
      ['# Hello\n\nbody', 'Hello'],
      // trailing # is stripped
      ['# Title #', 'Title'],
      ['# Title ###', 'Title'],
      ['#   Spaced   ', 'Spaced'],
      // first wins when there are multiple H1s
      ['# First\n\n# Second', 'First'],
    ]) {
      expect.soft(extractFirstH1(md), JSON.stringify(md)).toBe(expected);
    }
  });
  it('returns null when no H1', () => {
    expect(extractFirstH1('## Only H2')).toBeNull();
    expect(extractFirstH1('plain body')).toBeNull();
    expect(extractFirstH1('')).toBeNull();
  });
  it('returns first when multiple H1s', () => {
    expect(extractFirstH1('# First\n\n# Second')).toBe('First');
  });
  it('skips frontmatter', () => {
    const md = '---\ntitle: meta\n---\n\n# Real Title\n';
    expect(extractFirstH1(md)).toBe('Real Title');
  });
  it('skips fenced, tilde-fenced, and indented (4-space) code blocks', () => {
    for (const md of ['```\n# fake\n```\n\n# real\n', '~~~\n# fake\n~~~\n\n# real\n', '    # fake\n\n# real\n']) {
      expect.soft(extractFirstH1(md), JSON.stringify(md)).toBe('real');
    }
  });
  it('recognizes Setext H1', () => {
    expect(extractFirstH1('Title\n=====\n')).toBe('Title');
    expect(extractFirstH1('Multi line\n===\n')).toBe('Multi line');
  });
  it('does not treat # without space as H1', () => {
    // ATX requires space or end-of-line after #
    expect(extractFirstH1('#NoSpace\n')).toBeNull();
    expect(extractFirstH1('#\n')).toBe('');
  });
});
