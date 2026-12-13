import { describe, it, expect } from 'vitest';
import { applyH1Substitution } from '$lib/utils/placeholder';

describe('applyH1Substitution', () => {
  it('replaces the rightmost occurrence of the old H1 with the sanitized new H1', () => {
    for (const [file, oldH1, newH1, siblings, expected, label] of [
      ['第1章-开篇.md', '开篇', '序幕', [], '第1章-序幕.md', 'prefix preserved'],
      // contrived: prefix literal happens to contain the same characters as old H1
      ['第开篇章-开篇.md', '开篇', '终结', [], '第开篇章-终结.md', 'lastIndexOf when old H1 also appears in the prefix'],
      ['第1章-开篇.md', '开篇', 'a/b:c', [], '第1章-a-b-c.md', 'filesystem-forbidden chars sanitized'],
      ['开篇.md', '开篇', '序幕', [], '序幕.md', 'old H1 is the entire stem (no prefix)'],
      ['第1章-开篇.md', '开篇', '序幕', ['第1章-开篇.md'], '第1章-序幕.md', 'does not collide with itself'],
    ] as const) {
      expect.soft(applyH1Substitution(file, oldH1, newH1, [...siblings]), label).toBe(expected);
    }
  });

  it('returns null when there is nothing safe to substitute', () => {
    for (const [file, oldH1, newH1, label] of [
      ['chapter1.md', '开篇', '序幕', 'old H1 (sanitized) not in the filename — manual rename detach'],
      ['第1章-开篇.md', '开篇', '   ', 'sanitized new H1 is empty (nothing to substitute with)'],
      ['第1章-开篇.md', '   ', '序幕', 'sanitized old H1 is empty'],
      ['第1章-开篇.md', '开篇', '开篇 ', 'old and new H1 sanitize to the same stem'],
    ]) {
      expect.soft(applyH1Substitution(file, oldH1, newH1, []), label).toBeNull();
    }
  });

  it('bumps with " 2" suffix on sibling collision', () => {
    expect(applyH1Substitution('第1章-开篇.md', '开篇', '序幕', ['第1章-序幕.md'])).toBe(
      '第1章-序幕 2.md',
    );
  });
});
