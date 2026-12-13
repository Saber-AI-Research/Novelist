/**
 * The part of the window a popup may use, in client coordinates (the space of
 * `clientX/Y` and `getBoundingClientRect()`): the visual viewport, so what the
 * on-screen keyboard covers is excluded, minus the safe-area insets (notch,
 * rounded corners, home indicator) and an edge margin.
 */

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const EDGE_MARGIN_PX = 8;

function safeAreaInsets(): Bounds {
  const probe = document.createElement('div');
  probe.style.cssText = [
    'position:fixed',
    'visibility:hidden',
    'pointer-events:none',
    'padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)',
  ].join(';');
  document.body.appendChild(probe);
  const style = getComputedStyle(probe);
  const insets = {
    top: parseFloat(style.paddingTop) || 0,
    right: parseFloat(style.paddingRight) || 0,
    bottom: parseFloat(style.paddingBottom) || 0,
    left: parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return insets;
}

/** `zoom` is the root scale (`html { transform: scale() }`); insets are unscaled CSS pixels. */
export function visibleBounds(zoom = 1): Bounds {
  const safe = safeAreaInsets();
  const vv = window.visualViewport;
  const left = vv?.offsetLeft ?? 0;
  const top = vv?.offsetTop ?? 0;
  const width = vv?.width ?? window.innerWidth;
  const height = vv?.height ?? window.innerHeight;
  return {
    left: left + safe.left * zoom + EDGE_MARGIN_PX,
    top: top + safe.top * zoom + EDGE_MARGIN_PX,
    right: left + width - safe.right * zoom - EDGE_MARGIN_PX,
    bottom: top + height - safe.bottom * zoom - EDGE_MARGIN_PX,
  };
}

export interface PopupPlacement {
  left: number;
  top: number;
  /** Set when the popup is taller than the side it opens on and must scroll. */
  maxHeight: number | null;
}

/**
 * Place a popup next to the caret: below when it fits, otherwise above,
 * otherwise on the roomier side at that side's height. All values share one
 * coordinate space.
 */
export function placeNearCaret(
  caret: { left: number; top: number; bottom: number },
  size: { width: number; height: number },
  bounds: Bounds,
  gap: number,
): PopupPlacement {
  const below = bounds.bottom - caret.bottom - gap;
  const above = caret.top - gap - bounds.top;
  const openBelow = size.height <= below || (size.height > above && below >= above);
  const room = Math.max(0, openBelow ? below : above);
  const height = Math.min(size.height, room);
  const top = openBelow ? caret.bottom + gap : caret.top - gap - height;
  return {
    left: Math.max(bounds.left, Math.min(caret.left, bounds.right - size.width)),
    top: Math.max(bounds.top, Math.min(top, bounds.bottom - height)),
    maxHeight: size.height > room ? room : null,
  };
}
