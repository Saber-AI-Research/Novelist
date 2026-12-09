import { describe, it, expect, beforeEach } from 'vitest';

/**
 * [contract] uiStore — layout / zoom / theme / right-panel toggles.
 *
 * The store's constructor reads a handful of `localStorage` keys; tests clear
 * them in `beforeEach` but don't re-import the store (it's a singleton, and
 * module-top-level `applyEditorSettings` is harmless).
 *
 * `setZoom` writes directly to `document.documentElement.style` — happy-dom
 * provides a working documentElement so these assertions are real.
 */

import {
  uiStore,
  pickAutoZoomFromScreen,
  autoInitZoomFromScreen,
  migrateLegacyAutoZoomFromScreen,
} from '$lib/stores/ui.svelte';
import { platform } from '$lib/stores/platform.svelte';

const IOS_CAPABILITIES = {
  os: 'ios', is_mobile: true, native_menu: false, multi_window: false, pick_directory: false,
  external_processes: false, self_update: false, cli_shim: false, agent_bridge: false, file_watcher: false,
  plugin_install: false, export_formats: [],
} as const;

function resetStore() {
  localStorage.clear();
  uiStore.sidebarVisible = true;
  uiStore.outlineVisible = false;
  uiStore.activeRightPanel = null;
  uiStore.sidebarWidth = 240;
  uiStore.rightPanelWidth = 280;
  uiStore.splitRatio = 0.5;
  uiStore.zenMode = false;
  uiStore.settingsOpen = false;
  uiStore.settingsInitialSection = null;
  uiStore.sidebarDrawerOpen = false;
  uiStore.zoomLevel = 1;
  platform.viewportWidth = 1280;
  // Reset any inline transforms from previous test runs.
  document.documentElement.style.transform = '';
  document.documentElement.style.width = '';
  document.documentElement.style.height = '';
}

describe('[contract] uiStore — sidebar + outline toggles', () => {
  beforeEach(resetStore);

  it('toggleSidebar / toggleOutline / toggleZen / toggleSettings flip their respective booleans', () => {
    expect(uiStore.sidebarVisible).toBe(true);
    uiStore.toggleSidebar();
    expect(uiStore.sidebarVisible).toBe(false);
    uiStore.toggleSidebar();
    expect(uiStore.sidebarVisible).toBe(true);

    resetStore();
    uiStore.toggleOutline();
    expect(uiStore.outlineVisible).toBe(true);
    uiStore.toggleOutline();
    expect(uiStore.outlineVisible).toBe(false);

    resetStore();
    uiStore.toggleZen();
    expect(uiStore.zenMode).toBe(true);
    uiStore.toggleSettings();
    expect(uiStore.settingsOpen).toBe(true);
  });
});

describe('[contract] uiStore — touch shell', () => {
  beforeEach(resetStore);

  it('toggleSidebar drives the drawer (not the docked state) on phone layouts', () => {
    platform.viewportWidth = 390;
    expect(uiStore.sidebarIsDrawer).toBe(true);
    uiStore.toggleSidebar();
    expect(uiStore.sidebarDrawerOpen).toBe(true);
    expect(uiStore.sidebarVisible).toBe(true);
    expect(uiStore.sidebarShown).toBe(true);
    uiStore.closeSidebarDrawer();
    expect(uiStore.sidebarShown).toBe(false);
    uiStore.revealSidebar();
    expect(uiStore.sidebarDrawerOpen).toBe(true);
  });

  it('openSettings records the requested section; closing clears it', () => {
    uiStore.openSettings('sync');
    expect(uiStore.settingsOpen).toBe(true);
    expect(uiStore.settingsInitialSection).toBe('sync');
    uiStore.toggleSettings();
    expect(uiStore.settingsOpen).toBe(false);
    expect(uiStore.settingsInitialSection).toBeNull();
  });

  it('never applies the root zoom transform on mobile', () => {
    platform.setCapabilities({ ...IOS_CAPABILITIES, export_formats: [] });
    uiStore.setZoom(1.5, { userInitiated: true });
    expect(uiStore.zoomLevel).toBe(1);
    expect(document.documentElement.style.transform).toBe('');
    expect(localStorage.getItem('novelist-zoom')).toBeNull();
  });
});

describe('[contract] uiStore.toggleRightPanel (mutual exclusion)', () => {
  beforeEach(resetStore);

  it('closes the active panel when the same id is toggled again', () => {
    uiStore.toggleDraft();
    expect(uiStore.activeRightPanel).toBe('draft');
    expect(uiStore.draftVisible).toBe(true);
    uiStore.toggleDraft();
    expect(uiStore.activeRightPanel).toBeNull();
    expect(uiStore.draftVisible).toBe(false);
  });

  it('switches panels directly (draft -> snapshot without intermediate null)', () => {
    uiStore.toggleDraft();
    uiStore.toggleSnapshot();
    expect(uiStore.activeRightPanel).toBe('snapshot');
    expect(uiStore.draftVisible).toBe(false);
    expect(uiStore.snapshotVisible).toBe(true);
  });

  it('all right-panel visibility getters reflect the active panel (mutually exclusive)', () => {
    uiStore.toggleStats();
    expect(uiStore.statsVisible).toBe(true);
    expect(uiStore.templateVisible).toBe(false);
    expect(uiStore.snapshotVisible).toBe(false);
    expect(uiStore.draftVisible).toBe(false);
    expect(uiStore.literaryVisible).toBe(false);

    uiStore.toggleTemplate();
    expect(uiStore.templateVisible).toBe(true);
    expect(uiStore.statsVisible).toBe(false);

    uiStore.toggleLiterary();
    expect(uiStore.literaryVisible).toBe(true);
    expect(uiStore.templateVisible).toBe(false);
  });
});

describe('[contract] uiStore.setSidebarWidth / setRightPanelWidth / setSplitRatio', () => {
  beforeEach(resetStore);

  it('each setter clamps into its range and persists to localStorage', () => {
    const rows: Array<{
      label: string;
      set: (v: number) => void;
      get: () => number;
      key: string;
      low: number; min: number;
      high: number; max: number;
      mid: number; midStored: string;
    }> = [
      {
        label: 'setSidebarWidth [160, 480]', set: v => uiStore.setSidebarWidth(v), get: () => uiStore.sidebarWidth,
        key: 'novelist-sidebar-width', low: 50, min: 160, high: 9999, max: 480, mid: 300, midStored: '300',
      },
      {
        label: 'setRightPanelWidth [180, 500]', set: v => uiStore.setRightPanelWidth(v), get: () => uiStore.rightPanelWidth,
        key: 'novelist-right-panel-width', low: 10, min: 180, high: 9999, max: 500, mid: 300, midStored: '300',
      },
      {
        label: 'setSplitRatio [0.2, 0.8]', set: v => uiStore.setSplitRatio(v), get: () => uiStore.splitRatio,
        key: 'novelist-split-ratio', low: 0, min: 0.2, high: 1, max: 0.8, mid: 0.4, midStored: '0.4',
      },
    ];
    for (const row of rows) {
      resetStore();
      row.set(row.low);
      expect.soft(row.get(), `${row.label} low`).toBe(row.min);
      expect.soft(localStorage.getItem(row.key), `${row.label} low stored`).toBe(String(row.min));
      row.set(row.high);
      expect.soft(row.get(), `${row.label} high`).toBe(row.max);
      row.set(row.mid);
      expect.soft(row.get(), `${row.label} mid`).toBeCloseTo(row.mid);
      expect.soft(localStorage.getItem(row.key), `${row.label} mid stored`).toBe(row.midStored);
    }
  });
});

describe('[contract] uiStore zoom', () => {
  beforeEach(resetStore);

  it('zoomIn steps up by 0.1, clamped at 2.0', () => {
    uiStore.zoomLevel = 1.95;
    uiStore.zoomIn();
    // Max ceiling is 2.0 (Math.min).
    expect(uiStore.zoomLevel).toBeLessThanOrEqual(2.0);
    expect(uiStore.zoomLevel).toBeGreaterThan(1.95);
    uiStore.zoomLevel = 2.0;
    uiStore.zoomIn();
    expect(uiStore.zoomLevel).toBe(2.0);
    expect(localStorage.getItem('novelist-zoom-user-set')).toBe('1');
  });

  it('zoomOut steps down by 0.1, clamped at 0.5', () => {
    uiStore.zoomLevel = 0.55;
    uiStore.zoomOut();
    expect(uiStore.zoomLevel).toBeGreaterThanOrEqual(0.5);
    uiStore.zoomLevel = 0.5;
    uiStore.zoomOut();
    expect(uiStore.zoomLevel).toBe(0.5);
  });

  it('resetZoom sets 1.0 and clears transform inline styles', () => {
    uiStore.setZoom(1.5);
    expect(document.documentElement.style.transform).toBe('scale(1.5)');
    uiStore.resetZoom();
    expect(uiStore.zoomLevel).toBe(1);
    expect(document.documentElement.style.transform).toBe('');
    expect(localStorage.getItem('novelist-zoom')).toBe('1');
  });

  it('setZoom rounds to one decimal place and writes width/height inverse scale when zoom !== 1', () => {
    uiStore.setZoom(1.23456);
    expect(uiStore.zoomLevel).toBe(1.2);

    resetStore();
    uiStore.setZoom(2);
    expect(document.documentElement.style.width).toBe('50%');
    expect(document.documentElement.style.height).toBe('50%');
  });
});

describe('[contract] pickAutoZoomFromScreen', () => {
  it('picks 1.0 for normal widths, mild zoom for very wide unscaled displays, and never compounds OS DPI scaling', () => {
    for (const [logicalWidth, devicePixelRatio, expected] of [
      // normal logical widths
      [1024, 1, 1.0],
      [1920, 1, 1.0],
      [2559, 1, 1.0],
      // very wide unscaled displays
      [2560, 1, 1.1],
      [3439, 1, 1.1],
      [3840, 1, 1.2],
      [7680, 1, 1.2],
      // Windows/OS DPI scaling is not compounded
      [2560, 1.5, 1.0],
      [1920, 2, 1.0],
      [3840, 2, 1.0],
    ] as const) {
      expect.soft(
        pickAutoZoomFromScreen({ logicalWidth, devicePixelRatio }),
        `${logicalWidth}@${devicePixelRatio}x`,
      ).toBe(expected);
    }
  });
});

describe('[contract] autoInitZoomFromScreen — first-launch behavior', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('on fresh storage, picks zoom from the logical screen profile (1.0 on low-DPI) and writes the flag', () => {
    for (const [logicalWidth, expected] of [[3840, 1.2], [1920, 1.0]] as const) {
      localStorage.clear();
      const calls: number[] = [];
      autoInitZoomFromScreen({ setZoom: (l) => calls.push(l) }, { logicalWidth, devicePixelRatio: 1 });
      expect.soft(calls, `${logicalWidth}`).toEqual([expected]);
      expect.soft(localStorage.getItem('novelist-zoom-auto-inited'), `${logicalWidth}`).toBe('1');
    }
  });

  it('skips entirely when auto-inited flag is already set', () => {
    localStorage.setItem('novelist-zoom-auto-inited', '1');
    const calls: number[] = [];
    autoInitZoomFromScreen({ setZoom: (l) => calls.push(l) }, { logicalWidth: 3840, devicePixelRatio: 1 });
    expect(calls).toEqual([]);
  });

  it('respects pre-existing novelist-zoom (legacy users), only writes the flag', () => {
    localStorage.setItem('novelist-zoom', '0.8');
    const calls: number[] = [];
    autoInitZoomFromScreen({ setZoom: (l) => calls.push(l) }, { logicalWidth: 3840, devicePixelRatio: 1 });
    expect(calls).toEqual([]);
    expect(localStorage.getItem('novelist-zoom')).toBe('0.8');
    expect(localStorage.getItem('novelist-zoom-auto-inited')).toBe('1');
  });
});

describe('[contract] migrateLegacyAutoZoomFromScreen', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('downgrades the old 1.5 auto-pick on Windows-scaled 4K displays', () => {
    const calls: number[] = [];
    localStorage.setItem('novelist-zoom-auto-inited', '1');
    localStorage.setItem('novelist-zoom', '1.5');
    migrateLegacyAutoZoomFromScreen(
      { setZoom: (l) => { calls.push(l); localStorage.setItem('novelist-zoom', String(l)); } },
      { logicalWidth: 1920, devicePixelRatio: 2 },
    );
    expect(calls).toEqual([1.0]);
    expect(localStorage.getItem('novelist-zoom-dpi-v2-migrated')).toBe('1');
  });

  it('leaves explicit user zoom alone', () => {
    const calls: number[] = [];
    localStorage.setItem('novelist-zoom-auto-inited', '1');
    localStorage.setItem('novelist-zoom-user-set', '1');
    localStorage.setItem('novelist-zoom', '1.5');
    migrateLegacyAutoZoomFromScreen(
      { setZoom: (l) => calls.push(l) },
      { logicalWidth: 1920, devicePixelRatio: 2 },
    );
    expect(calls).toEqual([]);
    expect(localStorage.getItem('novelist-zoom')).toBe('1.5');
  });

  it('runs at most once', () => {
    const calls: number[] = [];
    localStorage.setItem('novelist-zoom-auto-inited', '1');
    localStorage.setItem('novelist-zoom-dpi-v2-migrated', '1');
    localStorage.setItem('novelist-zoom', '1.5');
    migrateLegacyAutoZoomFromScreen(
      { setZoom: (l) => calls.push(l) },
      { logicalWidth: 1920, devicePixelRatio: 2 },
    );
    expect(calls).toEqual([]);
  });
});

describe('[contract] uiStore.setTheme', () => {
  beforeEach(resetStore);

  it('updates themeId, persists, and refreshes currentTheme', () => {
    uiStore.setTheme('light');
    expect(uiStore.themeId).toBe('light');
    // loadThemeId reads back from the same localStorage key.
    expect(localStorage.getItem('novelist-theme')).toBe('light');
    expect(uiStore.currentTheme).toBeDefined();
  });
});

describe('[contract] uiStore.updateEditorSettings', () => {
  beforeEach(resetStore);

  it('merges partial patches, persists them, and applies CSS custom properties on the root', () => {
    uiStore.updateEditorSettings({ fontSize: 20 });
    expect(uiStore.editorSettings.fontSize).toBe(20);
    // Other defaults preserved.
    expect(uiStore.editorSettings.fontFamily).toBeTruthy();
    expect(uiStore.editorSettings.showLineNumbers).toBe(false);
    expect(uiStore.editorSettings.pageMode).toBe('page');
    expect(uiStore.editorSettings.paragraphStyle).toBe('spaced');
    expect(uiStore.editorSettings.textAlign).toBe('left');
    expect(uiStore.editorSettings.focusMode).toBe('off');
    expect(uiStore.editorSettings.typewriterMode).toBe(false);
    expect(uiStore.editorSettings.typewriterGuide).toBe(false);
    const stored = JSON.parse(localStorage.getItem('novelist-settings')!);
    expect(stored.fontSize).toBe(20);

    // CSS custom properties for font + layout
    resetStore();
    uiStore.updateEditorSettings({ fontSize: 18, lineHeight: 2.0, maxWidth: 800 });
    const root = document.documentElement;
    expect(root.style.getPropertyValue('--novelist-editor-font-size')).toBe('18px');
    expect(root.style.getPropertyValue('--novelist-editor-line-height')).toBe('2');
    expect(root.style.getPropertyValue('--novelist-editor-max-width')).toBe('800px');

    // Writing surface attributes & CSS variables
    uiStore.updateEditorSettings({
      showLineNumbers: true,
      pageMode: 'flat',
      paragraphStyle: 'indented',
      textAlign: 'justify',
      focusMode: 'paragraph',
      typewriterMode: true,
      typewriterGuide: true,
    });
    expect(root.dataset.pageMode).toBe('flat');
    expect(root.dataset.paragraphStyle).toBe('indented');
    expect(root.dataset.lineNumbers).toBe('true');
    expect(root.style.getPropertyValue('--novelist-editor-text-align')).toBe('justify');
    expect(root.style.getPropertyValue('--novelist-editor-text-indent')).toBe('2em');

    uiStore.updateEditorSettings({
      showLineNumbers: false,
      pageMode: 'page',
      paragraphStyle: 'spaced',
      textAlign: 'left',
    });
    expect(root.dataset.pageMode).toBe('page');
    expect(root.dataset.paragraphStyle).toBe('spaced');
    expect(root.dataset.lineNumbers).toBe('false');
    expect(root.style.getPropertyValue('--novelist-editor-text-align')).toBe('left');
    expect(root.style.getPropertyValue('--novelist-editor-text-indent')).toBe('0px');

    // multiple partial updates accumulate
    resetStore();
    uiStore.updateEditorSettings({ fontSize: 18 });
    uiStore.updateEditorSettings({ lineHeight: 2.2 });
    expect(uiStore.editorSettings.fontSize).toBe(18);
    expect(uiStore.editorSettings.lineHeight).toBe(2.2);
  });
});
