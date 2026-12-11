/**
 * Keep a `position: fixed` popup (context menu) inside the visible viewport,
 * including safe-area insets (notch, home indicator) and the on-screen
 * keyboard (visual viewport). The element keeps its own `left`/`top`; this
 * action only nudges them after layout and caps the height (scrolling the
 * popup) when it cannot fit.
 *
 * `enabled: false` leaves the raw placement untouched (desktop behavior).
 * Pass the anchor point as `x`/`y` so a re-positioned popup is re-clamped.
 */
import type { ActionReturn } from 'svelte/action';
import { visibleBounds } from '$lib/utils/visible-bounds';

export interface ClampToViewportOptions {
  enabled: boolean;
  /** Anchor point; a change re-runs the clamp. */
  x?: number;
  y?: number;
}

/** Nudge a laid-out `position: fixed` popup into the visible area (one-shot). */
export function clampPopup(node: HTMLElement) {
  node.style.maxHeight = '';
  node.style.overflowY = '';
  const rect = node.getBoundingClientRect();
  if (rect.width === 0 || node.offsetWidth === 0) return;
  // Root zoom (`html { transform: scale() }`): rects are post-transform,
  // inline left/top are pre-transform CSS pixels.
  const zoom = rect.width / node.offsetWidth || 1;
  const bounds = visibleBounds(zoom);

  let dx = 0;
  if (rect.right > bounds.right) dx = bounds.right - rect.right;
  if (rect.left + dx < bounds.left) dx = bounds.left - rect.left;

  let dy = 0;
  const available = Math.max(0, bounds.bottom - bounds.top);
  if (rect.height > available) {
    node.style.maxHeight = `${available / zoom}px`;
    node.style.overflowY = 'auto';
    dy = bounds.top - rect.top;
  } else {
    if (rect.bottom > bounds.bottom) dy = bounds.bottom - rect.bottom;
    if (rect.top + dy < bounds.top) dy = bounds.top - rect.top;
  }

  if (dx !== 0) node.style.left = `${(parseFloat(node.style.left) || 0) + dx / zoom}px`;
  if (dy !== 0) node.style.top = `${(parseFloat(node.style.top) || 0) + dy / zoom}px`;
}

export function clampToViewport(
  node: HTMLElement,
  options: ClampToViewportOptions,
): ActionReturn<ClampToViewportOptions> {
  // Deferred to a microtask: the component writes the new `left`/`top`
  // (and portals the node) in the same flush that calls the action.
  const schedule = (opts: ClampToViewportOptions) => {
    if (!opts.enabled) return;
    queueMicrotask(() => {
      if (node.isConnected) clampPopup(node);
    });
  };
  schedule(options);
  return {
    update(next) {
      schedule(next);
    },
  };
}
