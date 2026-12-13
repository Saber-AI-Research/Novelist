import { describe, it, expect, vi } from 'vitest';
import { makeResizeHandler } from '$lib/utils/resize-drag';

/** [contract] Resize handles follow one pointer of any type until it ends. */
function pointer(type: string, init: PointerEventInit): PointerEvent {
  return new PointerEvent(type, { isPrimary: true, cancelable: true, ...init });
}

function setup() {
  const setDragging = vi.fn();
  const onMove = vi.fn();
  const start = makeResizeHandler<number>({ setDragging, init: (e) => e.clientX, onMove });
  return { setDragging, onMove, start };
}

describe('[contract] makeResizeHandler', () => {
  for (const pointerType of ['mouse', 'touch', 'pen']) {
    it(`resizes with a ${pointerType} pointer`, () => {
      const { setDragging, onMove, start } = setup();
      start(pointer('pointerdown', { pointerId: 1, pointerType, clientX: 100 }));
      window.dispatchEvent(pointer('pointermove', { pointerId: 1, pointerType, clientX: 140 }));
      window.dispatchEvent(pointer('pointermove', { pointerId: 2, pointerType, clientX: 900 }));
      expect(onMove).toHaveBeenCalledTimes(1);
      expect(onMove.mock.calls[0][0].clientX).toBe(140);
      expect(onMove.mock.calls[0][1]).toBe(100);
      window.dispatchEvent(pointer('pointerup', { pointerId: 1, pointerType }));
      window.dispatchEvent(pointer('pointermove', { pointerId: 1, pointerType, clientX: 200 }));
      expect(onMove).toHaveBeenCalledTimes(1);
      expect(setDragging.mock.calls).toEqual([[true], [false]]);
    });
  }

  it('ends the drag when the system takes the gesture over', () => {
    const { setDragging, onMove, start } = setup();
    start(pointer('pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 0 }));
    window.dispatchEvent(pointer('pointercancel', { pointerId: 1, pointerType: 'touch' }));
    window.dispatchEvent(pointer('pointermove', { pointerId: 1, pointerType: 'touch', clientX: 50 }));
    expect(onMove).not.toHaveBeenCalled();
    expect(setDragging).toHaveBeenLastCalledWith(false);
  });

  it('ignores secondary buttons', () => {
    const { setDragging, start } = setup();
    start(pointer('pointerdown', { pointerId: 1, pointerType: 'mouse', button: 2 }));
    expect(setDragging).not.toHaveBeenCalled();
  });
});
