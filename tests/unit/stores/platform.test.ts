import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * [contract] platform store — native capabilities + window-size layout.
 * Layout is derived from the window width only (never the user agent):
 * mobile is phone < 672 and tablet above, at any width; desktop windows only
 * switch to the phone shell below 768px.
 */

const { getPlatformCapabilities, getLibraryPath } = vi.hoisted(() => ({
  getPlatformCapabilities: vi.fn(),
  getLibraryPath: vi.fn(),
}));
vi.mock('$lib/ipc/commands', () => ({ commands: { getPlatformCapabilities, getLibraryPath } }));

import {
  initPlatform,
  keyboardInsetFor,
  platform,
  shellLayoutFor,
} from '$lib/stores/platform.svelte';

const IOS = {
  os: 'ios',
  is_mobile: true,
  native_menu: false,
  multi_window: false,
  pick_directory: false,
  external_processes: false,
  self_update: false,
  cli_shim: false, agent_bridge: false,
  file_watcher: false,
  plugin_install: false,
  export_formats: [] as string[],
} as const;

beforeEach(() => {
  getPlatformCapabilities.mockReset();
  getLibraryPath.mockReset();
  platform.keyboardInset = 0;
  platform.viewportHeight = 800;
  platform.mousePointer = false;
  platform.libraryRoot = null;
});

describe('[precision] layout classification', () => {
  it('chooses the shell layout from the mobile flag and width', () => {
    for (const [mobile, width, expected] of [
      [false, 390, 'phone'], [false, 767, 'phone'], [false, 768, 'desktop'], [false, 1280, 'desktop'],
      // iPhone SE landscape stays a phone; half a 13" iPad and an upright
      // iPad mini are tablets; a 13" iPad in landscape never turns "desktop".
      [true, 390, 'phone'], [true, 667, 'phone'], [true, 678, 'tablet'], [true, 744, 'tablet'],
      [true, 1194, 'tablet'], [true, 1366, 'tablet'], [true, 1600, 'tablet'],
    ] as const) {
      expect.soft(shellLayoutFor(mobile, width), `shellLayoutFor(mobile=${mobile}, ${width})`).toBe(expected);
    }
  });
});

describe('[regression] on-screen keyboard height', () => {
  it('does not mistake a shortened Stage Manager window for a keyboard', () => {
    // 1000 → 700 tall at the same width: the taller baseline must not count.
    expect(keyboardInsetFor('ios', { innerHeight: 700, visibleHeight: 700, baselineHeight: 1000 })).toBe(0);
    expect(keyboardInsetFor('ios', { innerHeight: 834, visibleHeight: 424, baselineHeight: 1000 })).toBe(410);
  });

  it('compares against the tallest window on Android, which resizes it for the keyboard', () => {
    expect(keyboardInsetFor('android', { innerHeight: 520, visibleHeight: 520, baselineHeight: 840 })).toBe(320);
  });
});

describe('[contract] shell policy getters', () => {
  it('keeps the desktop shell for normal desktop windows', () => {
    platform.viewportWidth = 1000;
    expect(platform.layout).toBe('desktop');
    expect(platform.touchShell).toBe(false);
    expect(platform.sidebarDrawer).toBe(false);
    expect(platform.singlePane).toBe(false);
    expect(platform.splitAvailable).toBe(true);
  });

  it('collapses a phone-narrow desktop window into the touch shell', () => {
    platform.viewportWidth = 600;
    expect(platform.layout).toBe('phone');
    expect(platform.touchShell).toBe(true);
    expect(platform.sidebarDrawer).toBe(true);
    expect(platform.singlePane).toBe(true);
    expect(platform.splitAvailable).toBe(false);
  });

  it('uses drawers in iPad portrait and docks the sidebar in landscape', () => {
    platform.setCapabilities({ ...IOS, export_formats: [] });
    platform.viewportWidth = 834;
    expect(platform.layout).toBe('tablet');
    expect(platform.touchShell).toBe(true);
    expect(platform.sidebarDrawer).toBe(true);
    platform.viewportWidth = 1194;
    expect(platform.sidebarDrawer).toBe(false);
    expect(platform.singlePane).toBe(true);
    platform.viewportWidth = 1366;
    expect(platform.layout).toBe('tablet');
    expect(platform.sidebarDrawer).toBe(false);
    expect(platform.singlePane).toBe(true);
    // Split view never exists on mobile, even on a wide iPad.
    expect(platform.splitAvailable).toBe(false);
  });

  it('reports the on-screen keyboard only on mobile and above the threshold', () => {
    platform.keyboardInset = 300;
    expect(platform.keyboardOpen).toBe(false);
    platform.setCapabilities({ ...IOS, export_formats: [] });
    expect(platform.keyboardOpen).toBe(true);
    platform.keyboardInset = 60;
    expect(platform.keyboardOpen).toBe(false);
  });

  it('yields secondary bars only while a keyboard leaves little height', () => {
    platform.setCapabilities({ ...IOS, export_formats: [] });
    platform.viewportHeight = 420;
    expect(platform.keyboardCramped).toBe(false);
    platform.keyboardInset = 400;
    expect(platform.keyboardCramped).toBe(true);
    platform.viewportHeight = 640;
    expect(platform.keyboardCramped).toBe(false);
  });

  it('offers row dragging to a trackpad but not to a finger on mobile', () => {
    expect(platform.rowDragAvailable).toBe(true);
    platform.setCapabilities({ ...IOS, export_formats: [] });
    expect(platform.rowDragAvailable).toBe(false);
    platform.mousePointer = true;
    expect(platform.rowDragAvailable).toBe(true);
  });

  it('treats Enter as submit only from a hardware keyboard on mobile', () => {
    const physical = { key: 'Enter', code: 'Enter' };
    const onScreen = { key: 'Enter', code: '' };
    expect(platform.isHardwareEnter(onScreen)).toBe(true);
    platform.setCapabilities({ ...IOS, export_formats: [] });
    expect(platform.isHardwareEnter(physical)).toBe(true);
    expect(platform.isHardwareEnter({ key: 'a', code: 'Enter' })).toBe(false);
    expect(platform.isHardwareEnter(onScreen)).toBe(false);
    platform.keyboardInset = 400;
    expect(platform.isHardwareEnter(physical)).toBe(false);
  });

  it('exposes capabilities for gating desktop-only features', () => {
    expect(platform.can('multi_window')).toBe(true);
    platform.setCapabilities({ ...IOS, export_formats: ['markdown', 'html'] });
    expect(platform.can('multi_window')).toBe(false);
    expect(platform.can('plugin_install')).toBe(false);
    expect(platform.can('external_processes')).toBe(false);
    expect(platform.exportFormats).toEqual(['markdown', 'html']);
  });
});

describe('[contract] initPlatform', () => {
  it('stores native capabilities and the library root and mirrors them onto <html>', async () => {
    getPlatformCapabilities.mockResolvedValue({ ...IOS, os: 'android', plugin_install: true, export_formats: [] });
    getLibraryPath.mockResolvedValue({ status: 'ok', data: '/data/user/0/com.novelist.app/files/Projects' });
    await initPlatform();
    expect(platform.isAndroid).toBe(true);
    expect(platform.libraryRoot).toBe('/data/user/0/com.novelist.app/files/Projects');
    expect(document.documentElement.dataset.mobile).toBe('true');
    expect(document.documentElement.dataset.os).toBe('android');
    expect(document.documentElement.dataset.layout).toBeDefined();
  });

  it('does not resolve a library on desktop', async () => {
    getPlatformCapabilities.mockResolvedValue({
      ...IOS, os: 'macos', is_mobile: false, export_formats: ['html'],
    });
    await initPlatform();
    expect(getLibraryPath).not.toHaveBeenCalled();
    expect(platform.libraryRoot).toBeNull();
  });

  it('fails startup when the mobile library root is unavailable', async () => {
    getPlatformCapabilities.mockResolvedValue({ ...IOS, export_formats: [] });
    getLibraryPath.mockResolvedValue({ status: 'error', error: 'sandbox unavailable' });
    await expect(initPlatform()).rejects.toThrow('sandbox unavailable');
  });

  it('rejects instead of guessing a platform when the probe fails', async () => {
    getPlatformCapabilities.mockRejectedValue(new Error('ipc down'));
    await expect(initPlatform()).rejects.toThrow('ipc down');
    getPlatformCapabilities.mockResolvedValue(null);
    await expect(initPlatform()).rejects.toThrow('invalid payload');
  });
});
