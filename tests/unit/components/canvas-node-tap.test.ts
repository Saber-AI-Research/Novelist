import { describe, expect, it } from 'vitest';
import { isTapOnSelected, type NodePress } from '$lib/components/canvas/node-tap';

const press = (overrides: Partial<NodePress> = {}): NodePress => ({
  pointerType: 'touch',
  x: 100,
  y: 100,
  wasSelected: true,
  ...overrides,
});

describe('isTapOnSelected', () => {
  it('edits on a touch or pen tap of an already selected node', () => {
    expect(isTapOnSelected(press(), { clientX: 103, clientY: 98 })).toBe(true);
    expect(isTapOnSelected(press({ pointerType: 'pen' }), { clientX: 100, clientY: 100 })).toBe(true);
  });

  it('does not edit on any other press', () => {
    for (const [label, recorded, click] of [
      // only selects on the first tap, so a tap never edits an unselected node
      ['unselected node', press({ wasSelected: false }), { clientX: 100, clientY: 100 }],
      // mouse editing is left to dblclick
      ['mouse press', press({ pointerType: 'mouse' }), { clientX: 100, clientY: 100 }],
      // a press that travelled is a drag
      ['travelled press', press(), { clientX: 120, clientY: 100 }],
      ['no recorded press', null, { clientX: 100, clientY: 100 }],
    ] as const) {
      expect.soft(isTapOnSelected(recorded, click), label).toBe(false);
    }
  });
});
