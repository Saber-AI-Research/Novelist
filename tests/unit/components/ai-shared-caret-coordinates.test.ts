import { describe, it, expect } from 'vitest';
import { getCaretCoordinates } from '$lib/components/ai-shared/caret-coordinates';

/**
 * jsdom has no layout engine, so pixel values are 0 here — these tests pin the
 * contract (numeric fields, no throw, no leaked mirror node) rather than exact
 * geometry, which is exercised manually in the real webview.
 */
describe('getCaretCoordinates', () => {
  function makeTextarea(value: string): HTMLTextAreaElement {
    const el = document.createElement('textarea');
    el.value = value;
    document.body.appendChild(el);
    return el;
  }

  it('returns numeric top/left/height without throwing at any caret position', () => {
    for (const [label, value, caret] of [
      ['end of text', 'hello /', 7],
      ['arbitrary position', 'one @two three', 8],
      ['very end, empty trailing text', '/', 1],
    ] as const) {
      const el = makeTextarea(value);
      const coords = getCaretCoordinates(el, caret);
      expect.soft(typeof coords.top, label).toBe('number');
      expect.soft(typeof coords.left, label).toBe('number');
      expect.soft(typeof coords.height, label).toBe('number');
      expect.soft(Number.isNaN(coords.top), label).toBe(false);
      expect.soft(Number.isNaN(coords.left), label).toBe(false);
      el.remove();
    }
  });

  it('removes the mirror div it creates (no DOM leak)', () => {
    const el = makeTextarea('measure me @x');
    const before = document.body.childElementCount;
    getCaretCoordinates(el, 5);
    expect(document.body.childElementCount).toBe(before);
    el.remove();
  });
});
