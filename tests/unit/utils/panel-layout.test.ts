import { describe, it, expect } from 'vitest';
import { EDITOR_MIN_WIDTH, layoutRightPanels, type RightPanelRequest } from '$lib/utils/panel-layout';

/**
 * [regression] The outline and a second right panel docked together used to
 * squeeze the text column to 233–466px on landscape iPads, because the
 * outline's own width was never counted.
 */
const base: RightPanelRequest = {
  layout: 'tablet',
  viewportWidth: 1194,
  sidebarWidth: 240,
  outlineOpen: false,
  panelOpen: false,
  outlineWidth: 280,
  panelWidth: 380,
};

function editorWidth(request: RightPanelRequest): number {
  const result = layoutRightPanels(request);
  const outline = request.outlineOpen && (result.fitsBoth || !request.panelOpen) ? result.outlineWidth : 0;
  const panel = request.panelOpen ? result.panelWidth : 0;
  return request.viewportWidth - request.sidebarWidth - outline - panel;
}

describe('[precision] right panel layout', () => {
  it('keeps the writing column at its minimum on every landscape iPad', () => {
    for (const viewportWidth of [1080, 1133, 1180, 1194, 1366, 1390]) {
      for (const [outlineOpen, panelOpen] of [[true, false], [false, true], [true, true]]) {
        const request = { ...base, viewportWidth, outlineOpen, panelOpen };
        if (layoutRightPanels(request).asSheet) continue;
        expect.soft(editorWidth(request), `${viewportWidth} outline=${outlineOpen} panel=${panelOpen}`)
          .toBeGreaterThanOrEqual(EDITOR_MIN_WIDTH);
      }
    }
  });

  it('docks both panels only where both get a usable width', () => {
    expect(layoutRightPanels({ ...base, outlineOpen: true, panelOpen: true }))
      .toMatchObject({ asSheet: false, fitsBoth: false });
    expect(layoutRightPanels({ ...base, viewportWidth: 1366, outlineOpen: true, panelOpen: true }))
      .toEqual({ asSheet: false, fitsBoth: true, outlineWidth: 280, panelWidth: 286 });
  });

  it('shrinks a wide panel before turning it into a sheet', () => {
    expect(layoutRightPanels({ ...base, viewportWidth: 1133, panelOpen: true }))
      .toMatchObject({ asSheet: false, panelWidth: 333 });
    expect(layoutRightPanels({ ...base, viewportWidth: 1079, panelOpen: true }).asSheet).toBe(true);
  });

  it('always uses a sheet on phones and never limits desktop windows', () => {
    expect(layoutRightPanels({ ...base, layout: 'phone', panelOpen: true }).asSheet).toBe(true);
    expect(layoutRightPanels({ ...base, layout: 'desktop', viewportWidth: 900, outlineOpen: true, panelOpen: true }))
      .toEqual({ asSheet: false, fitsBoth: true, outlineWidth: 280, panelWidth: 380 });
  });
});
