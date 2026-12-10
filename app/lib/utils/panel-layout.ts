import type { FormFactor } from '$lib/stores/platform.svelte';

/** Width the writing column keeps before a right panel may dock beside it. */
export const EDITOR_MIN_WIDTH = 560;
/** Narrowest docked right panel; below this it opens as a sheet instead. */
export const DOCKED_PANEL_MIN_WIDTH = 280;

export interface RightPanelRequest {
  layout: FormFactor;
  viewportWidth: number;
  /** Width of a docked sidebar; 0 when hidden or shown as a drawer. */
  sidebarWidth: number;
  outlineOpen: boolean;
  /** One of draft / snapshots / stats / templates / study / extension is open. */
  panelOpen: boolean;
  /** User-chosen widths. */
  outlineWidth: number;
  panelWidth: number;
}

export interface RightPanelLayout {
  /** Panels open as an overlay sheet instead of docking. */
  asSheet: boolean;
  /** The outline and another panel can be docked at the same time. */
  fitsBoth: boolean;
  outlineWidth: number;
  panelWidth: number;
}

/**
 * Fit the outline and the other right panel next to the editor.
 *
 * Desktop windows keep the user's widths untouched. Tablets reserve
 * `EDITOR_MIN_WIDTH` for the text first: panels shrink to what is left, only
 * share the row when both still get a usable width, and fall back to a sheet
 * when not even one does.
 */
export function layoutRightPanels(request: RightPanelRequest): RightPanelLayout {
  const { layout, outlineWidth, panelWidth } = request;
  if (layout === 'desktop') return { asSheet: false, fitsBoth: true, outlineWidth, panelWidth };
  if (layout === 'phone') return { asSheet: true, fitsBoth: false, outlineWidth, panelWidth };

  const available = request.viewportWidth - request.sidebarWidth - EDITOR_MIN_WIDTH;
  const outlineMin = Math.min(outlineWidth, DOCKED_PANEL_MIN_WIDTH);
  const panelMin = Math.min(panelWidth, DOCKED_PANEL_MIN_WIDTH);
  const fitsBoth = available >= outlineMin + panelMin;
  if (request.outlineOpen && request.panelOpen && fitsBoth) {
    const outline = Math.min(outlineWidth, available - panelMin);
    return { asSheet: false, fitsBoth, outlineWidth: outline, panelWidth: Math.min(panelWidth, available - outline) };
  }
  // One panel at a time: the outline only decides when nothing else is open.
  const required = request.outlineOpen && !request.panelOpen ? outlineMin : panelMin;
  if (available < required) return { asSheet: true, fitsBoth: false, outlineWidth, panelWidth };
  return {
    asSheet: false,
    fitsBoth,
    outlineWidth: Math.min(outlineWidth, available),
    panelWidth: Math.min(panelWidth, available),
  };
}
