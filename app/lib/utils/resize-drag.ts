/**
 * Generic drag handler factory for resize operations (mouse, trackpad, touch
 * and pen).
 *
 * Captures a snapshot at pointerdown via `init(startEv)` (e.g. starting X and
 * width), then passes it to every `onMove` call so delta math doesn't
 * compound against a live reactive value. The handle needs `touch-action:
 * none`, otherwise the browser claims a touch drag as a scroll.
 */
export function makeResizeHandler<S = void>(opts: {
  /** Called with `true` on start and `false` on release. */
  setDragging: (v: boolean) => void;
  /** Called for every move of the dragging pointer; `start` is whatever `init` returned. */
  onMove: (ev: PointerEvent, start: S) => void;
  /** Captured once at pointerdown. Typical use: record startX and starting width. */
  init?: (startEv: PointerEvent) => S;
  /** Optional precondition; drag doesn't start if this returns false. */
  shouldStart?: () => boolean;
}): (e: PointerEvent) => void {
  return (e: PointerEvent) => {
    if (e.button !== 0 || !e.isPrimary) return;
    if (opts.shouldStart && !opts.shouldStart()) return;
    e.preventDefault();
    const pointerId = e.pointerId;
    opts.setDragging(true);
    const start = opts.init ? opts.init(e) : (undefined as unknown as S);
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) opts.onMove(ev, start);
    };
    // The system cancels a touch drag for its own gestures (Split View, app
    // switcher); without this the shell would stay in dragging state.
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      opts.setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };
}
