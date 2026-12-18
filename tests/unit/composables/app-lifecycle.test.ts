import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * [contract] useAppLifecycle — wires the auto-sync timer, the
 * onCloseRequested prompt for unsaved changes, and the beforeunload final
 * sync attempt. We capture the close-request handler and the sync-config
 * response so each branch can be driven directly.
 */

const { hoisted } = vi.hoisted(() => {
  const invoke = vi.fn();
  const confirmUnsaved = vi.fn();
  const unlisten = vi.fn();

  let closeRequestedHandler: ((ev: { preventDefault: () => void }) => Promise<void> | void) | null =
    null;
  const onCloseRequested = vi.fn(async (handler: any) => {
    closeRequestedHandler = handler;
    return unlisten;
  });

  const destroy = vi.fn();
  const getCurrentWindow = vi.fn(() => ({ onCloseRequested, destroy }));

  let powerStateHandler: ((ev: { payload: { suspended: boolean } }) => void) | null = null;
  const unlistenPower = vi.fn(() => { powerStateHandler = null; });
  const listen = vi.fn(async (event: string, handler: (ev: { payload: { suspended: boolean } }) => void) => {
    if (event === 'system-power-state') {
      powerStateHandler = handler;
      return unlistenPower;
    }
    return vi.fn();
  });

  const tabsState = {
    dirtyTabs: [] as { id: string; fileName: string }[],
    activeTab: null as { id: string; filePath: string } | null,
    saveAllDirty: vi.fn(async () => true),
    markSaved: vi.fn(),
  };

  return {
    hoisted: {
      invoke,
      confirmUnsaved,
      unlisten,
      listen,
      unlistenPower,
      getCurrentWindow,
      destroy,
      tabsState,
      getCloseHandler: () => closeRequestedHandler,
      resetCloseHandler: () => { closeRequestedHandler = null; },
      emitPowerState: (suspended: boolean) => { powerStateHandler?.({ payload: { suspended } }); },
      resetPowerHandler: () => { powerStateHandler = null; },
    },
  };
});

vi.mock('@tauri-apps/api/core', () => ({ invoke: hoisted.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: hoisted.listen }));
vi.mock('$lib/composables/unsaved-prompt.svelte', () => ({
  confirmUnsavedChanges: (opts: unknown) => hoisted.confirmUnsaved(opts),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: hoisted.getCurrentWindow }));

vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: {
    composingInput: () => undefined,
    get dirtyTabs() { return hoisted.tabsState.dirtyTabs; },
    get activeTab() { return hoisted.tabsState.activeTab; },
    saveAllDirty: () => hoisted.tabsState.saveAllDirty(),
    markSaved: (id: string) => hoisted.tabsState.markSaved(id),
  },
}));

vi.mock('$lib/stores/project.svelte', async () => {
  const { projectState } = await import('./project-state.svelte');
  return {
    projectStore: {
      get dirPath() { return projectState.dirPath; },
    },
  };
});

import {
  useAppLifecycle, AUTO_SYNC_INTERVAL_MS, AUTO_SYNC_RETRY_MS, EDITOR_RETRY_MAX_MS, isTransientSyncError,
  TRANSIENT_SYNC_MIN_DURATION_MS, TRANSIENT_SYNC_STALE_GAP_MS, ONLINE_SYNC_SETTLE_MS,
  WAKE_SYNC_SETTLE_MS, SLEEP_CLOCK_JUMP_MS, SYSTEM_POWER_STATE_EVENT,
  fullSyncRetryDelay, UPLOAD_DELAY_MS, UPLOAD_MAX_WAIT_MS, EDITOR_POLL_INTERVAL_MS, HIDDEN_EDITOR_POLL_MS,
  MOBILE_AUTOSAVE_DEBOUNCE_MS, FOREGROUND_RESYNC_MIN_MS,
} from '$lib/composables/app-lifecycle.svelte';
import { projectState } from './project-state.svelte';
import { projectSync, SYNC_SUCCESS_FLASH_MS } from '$lib/stores/project-sync.svelte';

const saveDirtyTabs = vi.fn(async () => {});

function ctx(isClosingTab = false) {
  return {
    t: (k: string) => k,
    isClosingTab: () => isClosingTab,
    saveDirtyTabs,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.invoke.mockReset();
  hoisted.confirmUnsaved.mockReset();
  hoisted.unlisten.mockReset();
  hoisted.listen.mockClear();
  hoisted.unlistenPower.mockClear();
  hoisted.getCurrentWindow.mockClear();
  hoisted.destroy.mockReset();
  hoisted.tabsState.dirtyTabs = [];
  hoisted.tabsState.activeTab = null;
  hoisted.tabsState.saveAllDirty.mockClear();
  hoisted.tabsState.markSaved.mockClear();
  projectState.dirPath = null;
  projectSync.busy = false;
  projectSync.projectDir = null;
  projectSync.outcome = 'idle';
  projectSync.lastStatus = null;
  projectSync.backgroundErrorFor = null;
  projectSync.backgroundError = '';
  projectSync.flashFor = null;
  projectSync.lastSyncFor = null;
  projectSync.lastSyncAt = null;
  hoisted.resetCloseHandler();
  hoisted.resetPowerHandler();
  saveDirtyTabs.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

async function flushListeners() {
  // listen() and onCloseRequested() return promises — drain them.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('[contract] useAppLifecycle — sync timer', () => {
  it('does not start a timer when no project is open', async () => {
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    expect(hoisted.invoke).not.toHaveBeenCalledWith('get_sync_config', expect.anything());
    teardown();
  });

  it('starts a timer when sync config is enabled (including legacy interval_minutes = 0) and skips it when disabled', async () => {
    projectState.dirPath = '/proj';
    for (const [label, config, advanceMs, syncs] of [
      ['enabled', { enabled: true, interval_minutes: 5 }, 1_000, true],
      ['legacy config storing interval_minutes = 0 keeps syncing', { enabled: true, interval_minutes: 0 }, 1_000, true],
      ['config.enabled is false', { enabled: false, interval_minutes: 5 }, 10 * 60 * 1000, false],
    ] as const) {
      hoisted.invoke.mockReset();
      hoisted.invoke.mockImplementation(async (cmd: string) => {
        if (cmd === 'get_sync_config') return config;
        return undefined;
      });
      const teardown = useAppLifecycle(ctx());
      await flushListeners();
      expect.soft(hoisted.invoke, label).toHaveBeenCalledWith('get_sync_config', { projectDir: '/proj' });
      // Advance time past the first interval and expect a sync_now invoke.
      hoisted.invoke.mockClear();
      await vi.advanceTimersByTimeAsync(advanceMs);
      if (syncs) expect.soft(hoisted.invoke, label).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      else expect.soft(hoisted.invoke, label).not.toHaveBeenCalledWith('sync_now', expect.anything());
      teardown();
    }
  });

  it('does not queue background scans while the manual sync action owns this project', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: true, interval_minutes: 0 } : undefined);
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    projectSync.projectDir = '/proj';
    projectSync.busy = true;
    hoisted.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    projectSync.busy = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    teardown();
  });

  it('swallows errors from get_sync_config', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockRejectedValueOnce(new Error('no config'));
    // Must not throw.
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    teardown();
  });

  it('rests full discovery after a manual result without letting editor polls postpone it forever', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: true } : undefined);
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    hoisted.invoke.mockClear();
    window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
      detail: { source: 'manual', projectDir: '/proj' },
    }));
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS - 1_000);
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    teardown();
  });

  it('ignores another project completion; a save in the manual cooldown uploads only that file', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: true } : undefined);
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    hoisted.invoke.mockClear();
    window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
      detail: { source: 'manual', projectDir: '/other' },
    }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
      detail: { source: 'manual', projectDir: '/proj' },
    }));
    hoisted.invoke.mockClear();
    window.dispatchEvent(new CustomEvent('novelist-file-saved', {
      detail: { filePath: '/proj/chapter.md' },
    }));
    await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files',
      { projectDir: '/proj', paths: ['chapter.md'] });
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    teardown();
  });

  it('swallows sync_now failures and keeps the timer running', async () => {
    projectState.dirPath = '/proj';
    const err = new Error('sync failed');
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      if (cmd === 'sync_now') throw err;
      return undefined;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(60 * 1000);
      await vi.advanceTimersByTimeAsync(60 * 1000); // second tick still fires
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('reports a failing background sync once and clears it after a clean run', async () => {
    projectState.dirPath = '/proj';
    projectSync.backgroundErrorFor = null;
    projectSync.backgroundError = '';
    let result: unknown = { errors: ['Remote listing failed'], conflicts: [], last_sync: null };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      if (cmd === 'sync_now') return result;
      return undefined;
    });
    const toasts: string[] = [];
    const clears: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    const onClear = (e: Event) => clears.push((e as CustomEvent<{ source: string }>).detail.source);
    window.addEventListener('novelist-operation-error', onError);
    window.addEventListener('novelist-operation-error-clear', onClear);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(toasts).toHaveLength(1);
      expect(projectSync.backgroundErrorFor).toBe('/proj');
      expect(projectSync.backgroundError).toBe('Remote listing failed');

      result = { errors: [], conflicts: [], last_sync: '2026-11-12T00:00:00Z' };
      // A failed automatic sync is retried sooner than the regular interval.
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(projectSync.backgroundErrorFor).toBeNull();
      expect(clears).toContain('sync');
      expect(projectSync.lastSyncFor).toBe('/proj');
      expect(projectSync.lastSyncAt).toBe('2026-11-12T00:00:00Z');
      expect(projectSync.flashFor).toBe('/proj');
      await vi.advanceTimersByTimeAsync(SYNC_SUCCESS_FLASH_MS);
      expect(projectSync.flashFor).toBeNull();
      expect(toasts).toHaveLength(1);
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      window.removeEventListener('novelist-operation-error-clear', onClear);
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] a dropped connection is retried quietly and shown only if it keeps failing', async () => {
    projectState.dirPath = '/proj';
    projectSync.backgroundErrorFor = null;
    projectSync.backgroundError = '';
    const dropped = 'Remote discovery: WebDAV PROPFIND failed: error sending request: client error (SendRequest): connection closed before message completed';
    let result: unknown = { errors: [dropped], conflicts: [], last_sync: null };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      if (cmd === 'sync_now') return result;
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(toasts).toHaveLength(0);
      expect(projectSync.backgroundErrorFor).toBeNull();

      // The retry recovers: nothing was ever shown, and the count starts over.
      result = { errors: [], conflicts: [], last_sync: '2026-11-27T00:00:00Z' };
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);

      // A connection that keeps failing is reported once, on the third run.
      result = { errors: [dropped], conflicts: [], last_sync: null };
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);
      // Consecutive failures back off: the third run comes a minute later.
      await vi.advanceTimersByTimeAsync(fullSyncRetryDelay(2));
      expect(toasts).toHaveLength(1);
      expect(projectSync.backgroundError).toBe('sync.error.networkRetrying');
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(1);
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] stays quiet across rapid transient failure bursts shorter than the minimum duration', async () => {
    projectState.dirPath = '/proj';
    projectSync.backgroundErrorFor = null;
    projectSync.backgroundError = '';
    const dnsError = 'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      if (cmd === 'sync_now') return { errors: [dnsError], conflicts: [], last_sync: null };
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      // First transient failure at 1 s.
      await vi.advanceTimersByTimeAsync(1_000);
      // Two rapid reconnect bursts inside 10 s (total < TRANSIENT_SYNC_MIN_DURATION_MS).
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(3);
      expect(toasts).toHaveLength(0);
      expect(projectSync.backgroundErrorFor).toBeNull();
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] resets stale transient failure streaks after a long offline gap', async () => {
    projectState.dirPath = '/proj';
    projectSync.backgroundErrorFor = null;
    projectSync.backgroundError = '';
    const dnsError = 'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      if (cmd === 'sync_now') return { errors: [dnsError], conflicts: [], last_sync: null };
      return undefined;
    });
    let online = true;
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);

      // Device goes offline longer than TRANSIENT_SYNC_STALE_GAP_MS (e.g. sleep).
      online = false;
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(TRANSIENT_SYNC_STALE_GAP_MS + 1_000);

      // Reconnecting runs one DNS failure; the stale pre-sleep streak must not immediately toast.
      online = true;
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      expect(toasts).toHaveLength(0);
      expect(TRANSIENT_SYNC_MIN_DURATION_MS).toBeGreaterThan(0);
    } finally {
      onLineSpy.mockRestore();
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      teardown();
    }
  });

  it('debounces online reconnect sync and cancels if offline fires before settling', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 5 };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-16T16:00:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      hoisted.invoke.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);

      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS - 1);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());

      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());

      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(1);
    } finally {
      teardown();
    }
  });

  it('classifies network failures and local sync-time edits, but not server or real conflict errors, as transient', () => {
    expect(isTransientSyncError('WebDAV GET failed: error sending request: connection reset by peer')).toBe(true);
    expect(isTransientSyncError('WebDAV PROPFIND failed: operation timed out')).toBe(true);
    expect(isTransientSyncError('Sync 《北京战争》：十丈黄尘千尺雪.md: Local file changed while syncing')).toBe(true);
    expect(isTransientSyncError('Sync a.md: Conflict: local and remote differ without a common unchanged version')).toBe(false);
    expect(isTransientSyncError('WebDAV PROPFIND failed with HTTP 401')).toBe(false);
    expect(isTransientSyncError('Project encryption is locked')).toBe(false);
  });

  it('runs the automatic full sync every five minutes after a clean run', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 0 };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-11-18T00:00:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(1_000);
    const fullSyncs = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now').length;
    expect(fullSyncs()).toBe(1);
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS - 2_000);
    expect(fullSyncs()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fullSyncs()).toBe(2);
    teardown();
  });

  it('re-arms when the sync config changes, e.g. after an import', async () => {
    projectState.dirPath = '/proj';
    let enabled = false;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled, interval_minutes: 30 };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    enabled = true;
    window.dispatchEvent(new CustomEvent('novelist-sync-config-changed', { detail: { projectDir: '/proj', source: 'settings' } }));
    await flushListeners();
    hoisted.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    teardown();
  });

  it('[regression] a save uploads through the editor lane without starting a whole-project scan', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 30 };
      return { files_downloaded: 0, errors: [], conflicts: [] };
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      const count = (name: string) => hoisted.invoke.mock.calls.filter(call => call[0] === name).length;
      expect(count('sync_now')).toBe(1);
      for (let i = 0; i < 5; i++) {
        window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/probe.md' } }));
        await vi.advanceTimersByTimeAsync(500);
      }
      // Saves that keep coming are coalesced into one upload once they pause.
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_editor_files', expect.anything());
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(count('sync_now')).toBe(1);
      expect(count('sync_editor_files')).toBe(1);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files',
        { projectDir: '/proj', paths: ['probe.md'] });
    } finally { teardown(); }
  });

  it('reconciles visible text while full discovery is pending and coalesces further saves', async () => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/proj/chapter.md' };
    const full = Promise.withResolvers<void>();
    const fast = Promise.withResolvers<{ files_downloaded: number; errors: string[] }>();
    let fastCalls = 0;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 30 };
      if (cmd === 'sync_now') return full.promise;
      if (cmd === 'sync_editor_files' && ++fastCalls === 1) return fast.promise;
      return { files_downloaded: 0, errors: [] };
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files',
        { projectDir: '/proj', paths: ['chapter.md'] });
      const saved = (filePath: string) => window.dispatchEvent(
        new CustomEvent('novelist-file-saved', { detail: { filePath } }));
      saved('/proj/chapter.md');
      saved('/proj/second.md');
      saved('/proj2/outside.md');
      expect(fastCalls).toBe(1);
      fast.resolve({ files_downloaded: 1, errors: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(fastCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(fastCalls).toBe(2);
      expect(hoisted.invoke).toHaveBeenLastCalledWith('sync_editor_files',
        { projectDir: '/proj', paths: ['chapter.md', 'second.md'] });
    } finally {
      teardown();
      fast.resolve({ files_downloaded: 0, errors: [] });
      full.resolve();
    }
  });

  it('keeps open documents responsive while resting between full project scans', async () => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/proj/chapter.md' };
    hoisted.invoke.mockImplementation(async (command: string) => command === 'get_sync_config'
      ? { enabled: true } : { files_downloaded: 0, errors: [], conflicts: [] });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      const count = (name: string) => hoisted.invoke.mock.calls.filter(call => call[0] === name).length;
      expect(count('sync_now')).toBe(1);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS - 1_000);
      expect(count('sync_now')).toBe(1);
      // The open chapter is checked every 15 s, not every second.
      expect(count('sync_editor_files')).toBe(AUTO_SYNC_INTERVAL_MS / EDITOR_POLL_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(count('sync_now')).toBe(2);
    } finally { teardown(); }
  });

  it.each(['rejection', 'path-error'])('retains a non-visible saved path after %s and retries with backoff', async (failure) => {
    projectState.dirPath = '/proj';
    let fastCalls = 0;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 30 };
      if (cmd === 'sync_editor_files' && ++fastCalls === 1) {
        if (failure === 'rejection') throw new Error('network unavailable');
        return { files_downloaded: 0, errors: ['GET unavailable'], conflicts: [] };
      }
      return { files_downloaded: 0, errors: [] };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      window.dispatchEvent(new CustomEvent('novelist-file-saved',
        { detail: { filePath: '/proj/non-visible.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(fastCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(fastCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fastCalls).toBe(2);
      expect(hoisted.invoke).toHaveBeenLastCalledWith('sync_editor_files',
        { projectDir: '/proj', paths: ['non-visible.md'] });
    } finally {
      teardown();
      error.mockRestore();
    }
  });

  it('ignores a sync config that resolves after a newer project switch', async () => {
    projectState.dirPath = '/projA';
    const configA = Promise.withResolvers<{ enabled: boolean; interval_minutes: number }>();
    const configB = Promise.withResolvers<{ enabled: boolean; interval_minutes: number }>();
    hoisted.invoke.mockImplementation(async (cmd: string, args: { projectDir: string }) => {
      if (cmd === 'get_sync_config') return args.projectDir === '/projA' ? configA.promise : configB.promise;
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    expect(hoisted.invoke).toHaveBeenCalledWith('get_sync_config', { projectDir: '/projA' });

    projectState.dirPath = '/projB';
    await flushListeners();
    expect(hoisted.invoke).toHaveBeenCalledWith('get_sync_config', { projectDir: '/projB' });

    configB.resolve({ enabled: true, interval_minutes: 30 });
    configA.resolve({ enabled: true, interval_minutes: 1 });
    await flushListeners();
    hoisted.invoke.mockClear();

    // Only the newest project's foreground receive poll survives the switch.
    await vi.advanceTimersByTimeAsync(999);
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    await vi.advanceTimersByTimeAsync(1);
    expect(hoisted.invoke).toHaveBeenCalledTimes(1);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/projB' });
    teardown();
  });

  it('does not start a timer when teardown happens before the sync config resolves', async () => {
    projectState.dirPath = '/proj';
    const config = Promise.withResolvers<{ enabled: boolean; interval_minutes: number }>();
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return config.promise;
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    teardown();

    config.resolve({ enabled: true, interval_minutes: 1 });
    await flushListeners();
    hoisted.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
  });
});

describe('[contract] useAppLifecycle — onCloseRequested', () => {
  it('registers a handler with the current window', async () => {
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    expect(hoisted.getCurrentWindow).toHaveBeenCalled();
    expect(hoisted.getCloseHandler()).toBeTruthy();
    teardown();
  });

  it('swallows close-listener registration failures', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const win = hoisted.getCurrentWindow();
    win.onCloseRequested.mockRejectedValueOnce(new Error('listener unavailable'));
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    expect(errorSpy).toHaveBeenCalledWith(
      '[lifecycle] failed to register close handler:',
      expect.any(Error),
    );
    teardown();
    errorSpy.mockRestore();
  });

  it('preventDefaults and returns early when tab-close is in flight', async () => {
    const teardown = useAppLifecycle(ctx(/* isClosingTab */ true));
    await flushListeners();
    const preventDefault = vi.fn();
    await hoisted.getCloseHandler()!({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(hoisted.confirmUnsaved).not.toHaveBeenCalled();
    teardown();
  });

  it('keeps close handler errors local to the handler', async () => {
    hoisted.tabsState.dirtyTabs = [{ id: 't1', fileName: 'a.md' }];
    hoisted.confirmUnsaved.mockRejectedValueOnce(new Error('dialog failed'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await expect(hoisted.getCloseHandler()!({ preventDefault: vi.fn() })).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(
      '[lifecycle] close-request handling failed:',
      expect.any(Error),
    );
    expect(hoisted.destroy).not.toHaveBeenCalled();
    teardown();
    errorSpy.mockRestore();
  });

  it('passes through silently when no dirty tabs', async () => {
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    const preventDefault = vi.fn();
    await hoisted.getCloseHandler()!({ preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(hoisted.confirmUnsaved).not.toHaveBeenCalled();
    teardown();
  });

  it('prompts for dirty tabs: save → save + destroy, "dont save" → destroy only, cancel → neither', async () => {
    for (const [choice, saves, destroys] of [
      ['save', true, true],
      ['discard', false, true],
      ['cancel', false, false],
    ] as const) {
      hoisted.resetCloseHandler();
      hoisted.confirmUnsaved.mockReset();
      hoisted.destroy.mockReset();
      hoisted.tabsState.saveAllDirty.mockClear();
      hoisted.tabsState.markSaved.mockClear();
      hoisted.tabsState.dirtyTabs = [{ id: 't1', fileName: 'a.md' }];
      hoisted.confirmUnsaved.mockResolvedValue(choice);
      const teardown = useAppLifecycle(ctx());
      await flushListeners();
      const preventDefault = vi.fn();
      await hoisted.getCloseHandler()!({ preventDefault });
      expect.soft(preventDefault, choice).toHaveBeenCalled();
      expect.soft(hoisted.confirmUnsaved, choice).toHaveBeenCalled();
      expect.soft(hoisted.tabsState.saveAllDirty.mock.calls.length > 0, `${choice}: saveAllDirty`).toBe(saves);
      expect.soft(hoisted.destroy.mock.calls.length > 0, `${choice}: destroy`).toBe(destroys);
      if (choice === 'cancel') expect.soft(hoisted.tabsState.markSaved, choice).not.toHaveBeenCalled();
      teardown();
    }
  });

  it('keeps the window open when saveAllDirty reports a save failure', async () => {
    hoisted.tabsState.dirtyTabs = [{ id: 't1', fileName: 'a.md' }];
    hoisted.confirmUnsaved.mockResolvedValue('save');
    hoisted.tabsState.saveAllDirty.mockResolvedValueOnce(false);
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    const preventDefault = vi.fn();
    await hoisted.getCloseHandler()!({ preventDefault });
    expect(preventDefault).toHaveBeenCalled();
    expect(hoisted.tabsState.saveAllDirty).toHaveBeenCalled();
    expect(hoisted.destroy).not.toHaveBeenCalled();
    teardown();
  });

  it('does NOT latch closeConfirmed after cancel — subsequent close re-prompts', async () => {
    hoisted.tabsState.dirtyTabs = [{ id: 't1', fileName: 'a.md' }];
    hoisted.confirmUnsaved.mockResolvedValueOnce('cancel');
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await hoisted.getCloseHandler()!({ preventDefault: vi.fn() });
    // Second close attempt: helper must be called again (not latched).
    hoisted.confirmUnsaved.mockResolvedValueOnce('discard');
    await hoisted.getCloseHandler()!({ preventDefault: vi.fn() });
    expect(hoisted.confirmUnsaved).toHaveBeenCalledTimes(2);
    expect(hoisted.destroy).toHaveBeenCalledTimes(1); // only the discard call destroyed
    teardown();
  });

  it('latches after confirm — second close request does not re-prompt', async () => {
    hoisted.tabsState.dirtyTabs = [{ id: 't1', fileName: 'a.md' }];
    hoisted.confirmUnsaved.mockResolvedValue('save');
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await hoisted.getCloseHandler()!({ preventDefault: vi.fn() });
    // Second invocation: confirmUnsaved must NOT be called again.
    hoisted.confirmUnsaved.mockClear();
    await hoisted.getCloseHandler()!({ preventDefault: vi.fn() });
    expect(hoisted.confirmUnsaved).not.toHaveBeenCalled();
    teardown();
  });
});

describe('[contract] useAppLifecycle — beforeunload', () => {
  it('fires sync_now only when a project is open', async () => {
    for (const dirPath of ['/proj', null]) {
      hoisted.invoke.mockReset();
      projectState.dirPath = dirPath;
      const teardown = useAppLifecycle(ctx());
      await flushListeners();
      hoisted.invoke.mockClear();
      hoisted.invoke.mockResolvedValue(undefined);
      window.dispatchEvent(new Event('beforeunload'));
      const label = `dirPath=${dirPath}`;
      if (dirPath) expect.soft(hoisted.invoke, label).toHaveBeenCalledWith('sync_now', { projectDir: dirPath });
      else expect.soft(hoisted.invoke, label).not.toHaveBeenCalled();
      teardown();
    }
  });
});

describe('[contract] useAppLifecycle — teardown', () => {
  it('unlistens close-requested, clears the sync interval, and removes beforeunload', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 1 };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    teardown();
    expect(hoisted.unlisten).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    removeSpy.mockRestore();
    // After teardown, interval no longer fires sync_now.
    hoisted.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });
});

describe('[regression] useAppLifecycle — desktop window hidden behind others', () => {
  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  const editorCalls = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_editor_files');

  beforeEach(() => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/proj/chapter.md' };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 0 };
      if (cmd === 'sync_editor_files') return { files_downloaded: 0, errors: [] };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-11-26T00:00:00Z' };
      return undefined;
    });
  });

  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('keeps pulling the open chapter every minute while hidden', async () => {
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(1_000); // visible: checked at once
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(0);
    hoisted.invoke.mockClear();
    // The check already due while visible still runs...
    await vi.advanceTimersByTimeAsync(EDITOR_POLL_INTERVAL_MS);
    expect(editorCalls()).toHaveLength(1);
    // ...then a hidden window waits a minute between checks.
    await vi.advanceTimersByTimeAsync(HIDDEN_EDITOR_POLL_MS - 1_000);
    expect(editorCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(editorCalls()).toEqual([
      ['sync_editor_files', { projectDir: '/proj', paths: ['chapter.md'] }],
      ['sync_editor_files', { projectDir: '/proj', paths: ['chapter.md'] }],
    ]);
    // Discovery of new files keeps its own five-minute cadence while hidden.
    await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
    expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    teardown();
  });

  it('checks the open chapter immediately when the window is shown or focused', async () => {
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(0);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(0);
    hoisted.invoke.mockClear();
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(editorCalls()).toHaveLength(1);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(editorCalls()).toHaveLength(2);
    teardown();
  });
});

describe('[regression] useAppLifecycle — desktop background flush', () => {
  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('does not save dirty tabs when a desktop window without sync is hidden', async () => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.dirtyTabs = [{ id: 'chapter', fileName: 'chapter.md' }] as never;
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: false } : undefined);
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      setVisibility('hidden');
      window.dispatchEvent(new Event('pagehide'));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(saveDirtyTabs).not.toHaveBeenCalled();
    } finally { teardown(); }
  });

  it('flushes a synced desktop project when its window is hidden', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: true } : { files_downloaded: 0, errors: [], conflicts: [] });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      setVisibility('hidden');
      await vi.waitFor(() => expect(saveDirtyTabs).toHaveBeenCalledTimes(1));
    } finally { teardown(); }
  });
});

describe('[regression] useAppLifecycle — editor sync retry backoff', () => {
  it('doubles the wait between retries while a failure persists, then resets', async () => {
    projectState.dirPath = '/proj';
    let failing = true;
    const times: number[] = [];
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') {
        times.push(Date.now());
        if (failing) return { files_downloaded: 0, errors: ['GET unavailable'], conflicts: [] };
      }
      return { files_downloaded: 0, errors: [], conflicts: [] };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS + 7_000 + 100);
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      expect(gaps.slice(0, 3)).toEqual([1_000, 2_000, 4_000]);
      // The same failure is logged once, not on every retry.
      expect(error).toHaveBeenCalledTimes(1);
      failing = false;
      await vi.advanceTimersByTimeAsync(8_000);
      const after = times.length;
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(times.length).toBe(after + 1);
    } finally { teardown(); error.mockRestore(); }
  });

  it('waits the maximum backoff after an error that needs the user', async () => {
    projectState.dirPath = '/proj';
    let calls = 0;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') {
        calls++;
        return { files_downloaded: 0, errors: ['Project encryption is locked, invalid, or authentication failed; no plaintext was sent'], conflicts: [] };
      }
      return { errors: [], conflicts: [] };
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await vi.advanceTimersByTimeAsync(EDITOR_RETRY_MAX_MS - 100);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(calls).toBe(2);
    } finally { teardown(); error.mockRestore(); }
  });
});

describe('[contract] useAppLifecycle — mobile persistence', () => {
  const MOBILE = {
    os: 'ios', is_mobile: true, native_menu: false, multi_window: false, pick_directory: false,
    external_processes: false, self_update: false, cli_shim: false, agent_bridge: false, file_watcher: false,
    export_formats: [],
  } as const;

  async function onMobile() {
    const { platform } = await import('$lib/stores/platform.svelte');
    platform.setCapabilities({ ...MOBILE, export_formats: [] });
  }

  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }

  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('registers no window close prompt on mobile', async () => {
    await onMobile();
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    expect(hoisted.getCloseHandler()).toBeNull();
    teardown();
  });

  it('debounces an auto-save after editor input', async () => {
    await onMobile();
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    document.body.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);
    document.body.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(MOBILE_AUTOSAVE_DEBOUNCE_MS - 1);
    expect(saveDirtyTabs).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(saveDirtyTabs).toHaveBeenCalledTimes(1);
    teardown();
  });

  it('flushes dirty tabs then syncs an enabled project when backgrounded', async () => {
    await onMobile();
    projectState.dirPath = '/library/Novel';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 0 };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(0);
    hoisted.invoke.mockClear();

    setVisibility('hidden');
    await vi.waitFor(() => {
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/library/Novel' });
    });
    expect(saveDirtyTabs).toHaveBeenCalledTimes(1);
    teardown();
  });

  it('does not sync a project without WebDAV sync when backgrounded', async () => {
    await onMobile();
    projectState.dirPath = '/library/Novel';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: false, interval_minutes: 0 };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(0);
    hoisted.invoke.mockClear();

    setVisibility('hidden');
    await vi.waitFor(() => expect(saveDirtyTabs).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    teardown();
  });

  it('does not poll from a backgrounded mobile app', async () => {
    await onMobile();
    projectState.dirPath = '/library/Novel';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/library/Novel/chapter.md' };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true, interval_minutes: 0 };
      return { files_downloaded: 0, errors: [], conflicts: [] };
    });
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    await vi.advanceTimersByTimeAsync(0);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(0);
    hoisted.invoke.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_editor_files', expect.anything());
    teardown();
  });

  it('[regression] keeps recent synced projects current while the library is showing', async () => {
    await onMobile();
    projectState.dirPath = null;
    hoisted.invoke.mockImplementation(async (cmd: string, args?: { projectDir?: string }) => {
      if (cmd === 'get_recent_projects') {
        return ['/lib/A', '/lib/B', '/lib/C', '/lib/D'].map(path => ({ path }));
      }
      if (cmd === 'get_sync_config') return { enabled: args?.projectDir !== '/lib/B' };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-11-30T00:00:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    try {
      const synced = () => hoisted.invoke.mock.calls
        .filter(([cmd]) => cmd === 'sync_now').map(([, args]) => (args as { projectDir: string }).projectDir);
      await vi.waitFor(() => expect(synced()).toEqual(['/lib/A', '/lib/C']));
      // Only the three most recent are considered; B does not sync at all.
      expect(hoisted.invoke).not.toHaveBeenCalledWith('get_sync_config', { projectDir: '/lib/D' });
      // Not again before the regular interval...
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS - 31_000);
      expect(synced()).toHaveLength(2);
      // ...and again once it has passed (checked every 30 s).
      await vi.advanceTimersByTimeAsync(61_000);
      expect(synced()).toEqual(['/lib/A', '/lib/C', '/lib/A', '/lib/C']);
    } finally { teardown(); }
  });

  it('does not sync library projects while a project is open', async () => {
    await onMobile();
    projectState.dirPath = '/library/Novel';
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'get_sync_config' ? { enabled: false } : undefined);
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('get_recent_projects');
    } finally { teardown(); }
  });

  it('saves the combined text after a remote change was merged into unsaved edits', async () => {
    await onMobile();
    const teardown = useAppLifecycle(ctx());
    await flushListeners();
    window.dispatchEvent(new CustomEvent('novelist-tab-merged', { detail: { filePath: '/x.md' } }));
    await vi.advanceTimersByTimeAsync(MOBILE_AUTOSAVE_DEBOUNCE_MS);
    expect(saveDirtyTabs).toHaveBeenCalledTimes(1);
    teardown();
  });
});

describe('[regression] useAppLifecycle — unhurried network cadence', () => {
  function setVisibility(state: 'hidden' | 'visible') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    document.dispatchEvent(new Event('visibilitychange'));
  }
  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('backs off failed automatic full syncs up to the regular interval', () => {
    expect([1, 2, 3, 4, 5, 6].map(fullSyncRetryDelay))
      .toEqual([30_000, 60_000, 120_000, 240_000, AUTO_SYNC_INTERVAL_MS, AUTO_SYNC_INTERVAL_MS]);
  });

  it('uploads at least every 30 s while saves keep coming', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => cmd === 'get_sync_config'
      ? { enabled: true } : { files_downloaded: 0, errors: [], conflicts: [] });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      const uploads = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_editor_files');
      for (let elapsed = 0; elapsed < UPLOAD_MAX_WAIT_MS; elapsed += 2_000) {
        window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(uploads()).toHaveLength(1);
    } finally { teardown(); }
  });

  it('sends pending uploads at once when the window is hidden', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => cmd === 'get_sync_config'
      ? { enabled: true } : { files_downloaded: 0, errors: [], conflicts: [] });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      setVisibility('hidden');
      await vi.waitFor(() => expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files',
        { projectDir: '/proj', paths: ['a.md'] }));
    } finally { teardown(); }
  });

  it('re-scans the project on return at most once a minute', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => cmd === 'get_sync_config'
      ? { enabled: true } : { files_downloaded: 0, errors: [], conflicts: [], last_sync: '2026-11-30T00:00:00Z' });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      const fullSyncs = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now').length;
      const afterHide = () => { setVisibility('hidden'); return vi.advanceTimersByTimeAsync(0); };
      await afterHide(); // leaving always flushes with a full sync
      const before = fullSyncs();
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      expect(fullSyncs()).toBe(before);
      await afterHide();
      await vi.advanceTimersByTimeAsync(FOREGROUND_RESYNC_MIN_MS);
      const later = fullSyncs();
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      expect(fullSyncs()).toBe(later + 1);
    } finally { teardown(); }
  });

  it('surfaces editor sync conflicts in projectSync.lastStatus without console.error spam', async () => {
    projectState.dirPath = '/proj';
    const { projectSync } = await import('$lib/stores/project-sync.svelte');
    const opError = vi.fn();
    window.addEventListener('novelist-operation-error', opError);
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') {
        return {
          files_uploaded: 0,
          files_downloaded: 0,
          conflicts: ['ch1.md'],
          errors: ['Sync ch1.md: Conflict: local and remote differ without a common unchanged version'],
          last_sync: '2026-12-08T10:00:00Z',
        };
      }
      return { files_uploaded: 0, files_downloaded: 0, errors: [], conflicts: [] };
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch1.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await vi.waitFor(() => {
        expect(projectSync.lastStatus?.conflicts).toEqual(['ch1.md']);
      });
      expect(projectSync.backgroundErrorFor).toBe('/proj');
      expect(opError).toHaveBeenCalledOnce();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      teardown();
      errorSpy.mockRestore();
      window.removeEventListener('novelist-operation-error', opError);
    }
  });

  it('[regression] enforces ONLINE_SYNC_SETTLE_MS across 1s timer, focus poll, and editor queue after expired offline scan', async () => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/proj/chapter.md' };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') return { files_uploaded: 0, files_downloaded: 0, errors: [], conflicts: [] };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-16T00:00:00Z' };
      return undefined;
    });
    let online = true;
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      // Go offline long enough for nextFullScanAt to expire.
      online = false;
      window.dispatchEvent(new Event('offline'));
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS + 1_000);
      hoisted.invoke.mockClear();

      // Reconnect: neither the 1s timer nor focus nor editor drain may fire before ONLINE_SYNC_SETTLE_MS.
      online = true;
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS - 1_001);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_editor_files')).toHaveLength(0);

      // Once the settle timer elapses, queued editor sync and full sync both run.
      await vi.advanceTimersByTimeAsync(1);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['chapter.md'] });
    } finally {
      onLineSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] schedules backoff or resets failure streaks on manual sync completion depending on outcome', async () => {
    projectState.dirPath = '/proj';
    const dropped = 'WebDAV PROPFIND failed: error sending request: client error (SendRequest): connection closed before message completed';
    let syncResult: unknown = { errors: [], conflicts: [], last_sync: '2026-12-16T00:00:00Z' };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return syncResult;
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      hoisted.invoke.mockClear();

      // 1. Failing manual sync (non-conflict error in lastStatus) must back off to AUTO_SYNC_RETRY_MS, not 5 min.
      projectSync.projectDir = '/proj';
      projectSync.lastStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['WebDAV PUT returned 500 Internal Server Error'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/proj' },
      }));
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS - 1_000);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });

      // 2. Build a transient failure streak (2 runs) then settle via a clean manual sync.
      syncResult = { errors: [dropped], conflicts: [], last_sync: null };
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);

      projectSync.lastStatus = {
        last_sync: '2026-12-16T01:00:00Z',
        files_uploaded: 1,
        files_downloaded: 0,
        errors: [],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      hoisted.invoke.mockClear();
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/proj' },
      }));
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS - 1_000);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
      // Next background failure starts fresh from streak=1 so it still stays silent (never toasts immediately).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      expect(toasts).toHaveLength(0);
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] clears sync toast and error state when sync is disabled, switched, or closed', async () => {
    let enabled = true;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled };
      return undefined;
    });
    const clears: string[] = [];
    const onClear = (e: Event) => clears.push((e as CustomEvent<{ source: string }>).detail.source);
    window.addEventListener('novelist-operation-error-clear', onClear);
    projectState.dirPath = '/projA';
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      expect(clears).toEqual([]);

      // Switching projects clears sync toast.
      projectState.dirPath = '/projB';
      await flushListeners();
      expect(clears).toEqual(['sync']);

      // Disabling sync on current project clears error state, outcome, lastStatus, and sync toast.
      projectSync.projectDir = '/projB';
      projectSync.outcome = 'error';
      projectSync.backgroundErrorFor = '/projB';
      projectSync.backgroundError = 'Network failed';
      projectSync.lastStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['Network failed'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      enabled = false;
      window.dispatchEvent(new CustomEvent('novelist-sync-config-changed', {
        detail: { projectDir: '/projB', source: 'settings' },
      }));
      await flushListeners();
      expect(projectSync.backgroundErrorFor).toBeNull();
      expect(projectSync.backgroundError).toBe('');
      expect(projectSync.outcome).toBe('idle');
      expect(projectSync.lastStatus).toBeNull();
      expect(clears).toEqual(['sync', 'sync']);

      // Closing the project clears sync toast as well.
      projectState.dirPath = null;
      await flushListeners();
      expect(clears).toEqual(['sync', 'sync', 'sync']);
    } finally {
      window.removeEventListener('novelist-operation-error-clear', onClear);
      teardown();
    }
  });

  it('[regression] triggers sync_now after editor recovery from failure or clean upload clearing manual error', async () => {
    projectState.dirPath = '/proj';
    let fullResult: unknown = { errors: [], conflicts: [], last_sync: '2026-12-16T00:00:00Z' };
    let failEditorOnce = false;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return fullResult;
      if (cmd === 'sync_editor_files') {
        if (failEditorOnce) {
          failEditorOnce = false;
          throw new Error('editor timeout');
        }
        return { files_uploaded: 1, files_downloaded: 0, errors: [], conflicts: [] };
      }
      return undefined;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      hoisted.invoke.mockClear();

      // Case 1: manual sync fails (dispatching real novelist-sync-completed so fullSyncFailures > 0),
      // then a clean editor upload triggers sync_now recovery and clears outcome.
      projectSync.projectDir = '/proj';
      projectSync.outcome = 'error';
      projectSync.lastStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['Offline'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/proj' },
      }));
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      expect(projectSync.outcome).toBe('idle');

      // Case 2: fullSyncFailures > 0 (failed background sync) + editor fails then recovers -> triggers sync_now.
      fullResult = { errors: ['Remote listing failed'], conflicts: [], last_sync: null };
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      hoisted.invoke.mockClear();
      fullResult = { errors: [], conflicts: [], last_sync: '2026-12-16T02:00:00Z' };
      failEditorOnce = true;
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/b.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
      await vi.advanceTimersByTimeAsync(1_000);
      await flushListeners();
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    } finally {
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] triggers sync_now on clean editor upload after a transient background failure', async () => {
    projectState.dirPath = '/proj';
    const dnsError = 'Remote discovery: WebDAV PROPFIND failed: error sending request: client error (Connect): dns error';
    let fullResult: unknown = { errors: [dnsError], conflicts: [], last_sync: null };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return fullResult;
      if (cmd === 'sync_editor_files') return { files_uploaded: 1, files_downloaded: 0, errors: [], conflicts: [] };
      return undefined;
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      // Initial background sync fails transiently -> transientSyncFailures = 1, fullSyncFailures = 1, outcome stays idle.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(projectSync.outcome).toBe('idle');
      hoisted.invoke.mockClear();

      // Clean editor upload without prior editor failure recovers immediately without waiting AUTO_SYNC_RETRY_MS.
      fullResult = { errors: [], conflicts: [], last_sync: '2026-12-16T03:00:00Z' };
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/c.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['c.md'] });
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    } finally {
      warnSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] does not treat an editor upload ending with conflicts as recovery from editor failure', async () => {
    projectState.dirPath = '/proj';
    let fullResult: unknown = { errors: ['Remote listing failed'], conflicts: [], last_sync: null };
    let editorAttempt = 0;
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return fullResult;
      if (cmd === 'sync_editor_files') {
        editorAttempt++;
        if (editorAttempt === 1) throw new Error('editor timeout');
        return {
          files_uploaded: 0,
          files_downloaded: 0,
          errors: ['Sync ch1.md: Conflict: diff'],
          conflicts: ['ch1.md'],
          last_sync: null,
        };
      }
      return undefined;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      hoisted.invoke.mockClear();

      fullResult = { errors: [], conflicts: [], last_sync: '2026-12-16T04:00:00Z' };
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch1.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await vi.advanceTimersByTimeAsync(1_000);
      await flushListeners();
      expect(editorAttempt).toBe(2);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    } finally {
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] updates lastFullSyncAt on failed manual sync so immediate foreground return respects backoff', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-16T00:00:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(FOREGROUND_RESYNC_MIN_MS + 1_000);
      hoisted.invoke.mockClear();

      projectSync.projectDir = '/proj';
      projectSync.lastStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['WebDAV PUT returned 500 Internal Server Error'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/proj' },
      }));

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await flushListeners();
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());

      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      teardown();
    }
  });

  it('[regression] keeps onlineSettleTimer device-scoped across project switches and avoids post-manual duplicate scans', async () => {
    projectState.dirPath = '/projA';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-16T05:00:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      hoisted.invoke.mockClear();

      // Switch projects while onlineSettleTimer is pending: timer must still gate and then sync /projB.
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(500);
      projectState.dirPath = '/projB';
      await flushListeners();
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS - 501);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
      await vi.advanceTimersByTimeAsync(1);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/projB' });

      // If a manual sync already completed after 'online' fired, onlineSettleTimer must not duplicate sync_now.
      hoisted.invoke.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(500);
      projectSync.projectDir = '/projB';
      projectSync.lastStatus = {
        last_sync: '2026-12-16T05:01:00Z',
        files_uploaded: 0,
        files_downloaded: 0,
        errors: [],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/projB' },
      }));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      expect(hoisted.invoke).not.toHaveBeenCalledWith('sync_now', expect.anything());
    } finally {
      teardown();
    }
  });

  it('[regression] unblocks close, background flush, and beforeunload during onlineSettleTimer and pending editor retries', async () => {
    projectState.dirPath = '/proj';
    let editorAttempts = 0;
    let failNextEditor = false;
    const editorInFlightFlush = Promise.withResolvers<{ files_uploaded: number; files_downloaded: number; errors: string[] }>();
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') {
        editorAttempts++;
        if (editorAttempts === 1 || failNextEditor) {
          failNextEditor = false;
          throw new Error('temporary network drop');
        }
        if (editorAttempts === 2) return editorInFlightFlush.promise;
        return { files_uploaded: 1, files_downloaded: 0, errors: [] };
      }
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-16T06:00:00Z' };
      return undefined;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();

      // 1. Trigger a failed editor upload so a.md stays in editorQueue waiting on editorRetryTimer.
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/a.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      expect(editorAttempts).toBe(1);

      // Window close must intercept on editorQueue.size > 0, clear editorRetryTimer, and flush a.md.
      const preventDefault = vi.fn();
      const closePromise = hoisted.getCloseHandler()!({ preventDefault });
      await flushListeners();
      expect(preventDefault).toHaveBeenCalled();
      expect(editorAttempts).toBe(2);
      editorInFlightFlush.resolve({ files_uploaded: 1, files_downloaded: 0, errors: [] });
      await closePromise;
      expect(hoisted.destroy).toHaveBeenCalledOnce();

      // 2a. Background flush clears onlineSettleTimer and immediately flushes pending uploads.
      hoisted.invoke.mockClear();
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/b.md' } }));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => {
        expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['b.md'] });
      });

      // 2b. Background flush while editorRetryTimer is actively pending clears the timer and flushes immediately.
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      failNextEditor = true;
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/b2.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      hoisted.invoke.mockClear();
      const beforeHide = Date.now();
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.waitFor(() => {
        expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['b2.md'] });
      });
      expect(Date.now() - beforeHide).toBeLessThan(1_000);

      // 3a. beforeunload clears onlineSettleTimer and immediately flushes pending uploads.
      hoisted.invoke.mockClear();
      window.dispatchEvent(new Event('online'));
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/c.md' } }));
      window.dispatchEvent(new Event('beforeunload'));
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['c.md'] });

      // 3b. beforeunload while editorRetryTimer is actively pending clears the timer and flushes immediately.
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      failNextEditor = true;
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/c2.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      hoisted.invoke.mockClear();
      window.dispatchEvent(new Event('beforeunload'));
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['c2.md'] });
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      editorInFlightFlush.resolve({ files_uploaded: 0, files_downloaded: 0, errors: [] });
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] latches one-shot editor recovery per outage so persistent sync_now failures respect fullSyncRetryDelay backoff', async () => {
    projectState.dirPath = '/proj';
    projectSync.lastSyncFor = '/proj';
    projectSync.lastSyncAt = '2026-12-16T00:00:00Z';
    let fullSyncMode: 'reject' | 'error' | 'clean' = 'reject';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_editor_files') {
        return { files_uploaded: 1, files_downloaded: 0, errors: [], conflicts: [] };
      }
      if (cmd === 'sync_now') {
        if (fullSyncMode === 'reject') throw new Error('Remote tree listing failed');
        if (fullSyncMode === 'error') {
          return { errors: ['Sibling file failed'], conflicts: [], last_sync: null };
        }
        return { errors: [], conflicts: [], last_sync: '2026-12-16T01:00:00Z' };
      }
      return undefined;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      // Initial background sync rejects -> synthesizes lastStatus and starts fullSyncFailures = 1.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(projectSync.projectDir).toBe('/proj');
      expect(projectSync.lastStatus).toEqual({
        last_sync: '2026-12-16T00:00:00Z',
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['Remote tree listing failed'],
        in_progress: false,
        adoptable_project_id: null,
        conflicts: [],
      });
      expect(projectSync.backgroundErrorFor).toBe('/proj');
      expect(projectSync.backgroundError).toBe('Remote tree listing failed');

      const syncNowCount = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now').length;
      hoisted.invoke.mockClear();
      fullSyncMode = 'error';

      // First editor save during outage triggers one-shot recovery sync_now, which still fails (fullSyncFailures = 2 -> 60s backoff).
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch1.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(1);

      // Subsequent editor saves during the same outage must NOT bypass fullSyncRetryDelay(2) backoff.
      await vi.advanceTimersByTimeAsync(10_000);
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch2.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', { projectDir: '/proj', paths: ['ch2.md'] });
      expect(syncNowCount()).toBe(1);

      // A manual sync completion starts a fresh one-shot allowance (then latches again if sync_now still fails).
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
        detail: { source: 'manual', projectDir: '/proj' },
      }));
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch3.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(2);

      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch4.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(2);

      // Settled online reconnect resets the one-shot allowance for the next outage burst.
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(ONLINE_SYNC_SETTLE_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(3);

      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch5.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(4);

      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch6.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(4);

      // Outage clears on the scheduled backoff run -> resets latch so a later outage gets one-shot recovery again.
      fullSyncMode = 'clean';
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(5);
      expect(projectSync.backgroundErrorFor).toBeNull();

      fullSyncMode = 'error';
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_INTERVAL_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(6);

      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/ch7.md' } }));
      await vi.advanceTimersByTimeAsync(UPLOAD_DELAY_MS);
      await flushListeners();
      expect(syncNowCount()).toBe(7);
    } finally {
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] surfaces permanent errors ahead of transient ones, handles password-invalid, and localizes legacyMoved in backgroundSyncProblem', async () => {
    projectState.dirPath = '/proj';
    const transient = 'WebDAV GET failed: error sending request: connection reset by peer';
    const permanent = 'WebDAV PUT returned 507 Insufficient Storage';
    let bgResult: unknown = { errors: [transient, permanent], conflicts: [], last_sync: null };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'sync_now') return bgResult;
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      // First run: permanent 507 is chosen over transient connection reset, so it surfaces immediately.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(projectSync.backgroundError).toBe('sync.error.quotaExceeded');
      expect(toasts).toHaveLength(1);

      // project_encryption_password_invalid maps to sync.action.encryptionLocked.
      bgResult = { errors: ['project_encryption_password_invalid'], conflicts: [], last_sync: null };
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(projectSync.backgroundError).toBe('sync.action.encryptionLocked');

      // adoptable_project_id with empty errors maps to sync.error.legacyMoved.
      bgResult = { errors: [], conflicts: [], adoptable_project_id: 'adopt-id', last_sync: null };
      await vi.advanceTimersByTimeAsync(fullSyncRetryDelay(2));
      expect(projectSync.backgroundError).toBe('sync.error.legacyMoved');
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      errorSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] suspends all background sync across DarkWake sleep cycles and settles on real wake', async () => {
    projectState.dirPath = '/proj';
    hoisted.tabsState.activeTab = { id: 'chapter', filePath: '/proj/chapter.md' };
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'get_system_power_state') return { suspended: false };
      if (cmd === 'sync_editor_files') return { files_uploaded: 1, files_downloaded: 0, errors: [], conflicts: [] };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-18T10:08:13Z' };
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      expect(hoisted.listen).toHaveBeenCalledWith(SYSTEM_POWER_STATE_EVENT, expect.any(Function));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      hoisted.invoke.mockClear();

      // Enter sleep/DarkWake: no syncs may run across 30 minutes of ticks, reconnects, focus, or local saves.
      hoisted.emitPowerState(true);
      window.dispatchEvent(new CustomEvent('novelist-file-saved', { detail: { filePath: '/proj/draft.md' } }));
      for (let i = 0; i < 6; i++) {
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('focus'));
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      }
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_editor_files')).toHaveLength(0);
      expect(toasts).toHaveLength(0);

      // Wake up, followed 200 ms later by 'online': must still wait the full WAKE_SYNC_SETTLE_MS (3 s).
      hoisted.emitPowerState(false);
      await vi.advanceTimersByTimeAsync(200);
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(WAKE_SYNC_SETTLE_MS - 201);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_editor_files')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      await flushListeners();
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_editor_files', {
        projectDir: '/proj',
        paths: expect.arrayContaining(['draft.md', 'chapter.md']),
      });
    } finally {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      window.removeEventListener('novelist-operation-error', onError);
      teardown();
    }
  });

  it('[regression] suppresses transient failure notices when sleep interrupts an in-flight sync and resets streak on wake', async () => {
    projectState.dirPath = '/proj';
    const rawDns =
      'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';
    let mode: 'fail' | 'in-flight' | 'clean' = 'fail';
    const inFlightSync = Promise.withResolvers<{ errors: string[]; conflicts: string[]; last_sync: string | null }>();
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'get_system_power_state') return { suspended: false };
      if (cmd === 'sync_now') {
        if (mode === 'in-flight') return inFlightSync.promise;
        if (mode === 'fail') return { errors: [rawDns], conflicts: [], last_sync: null };
        return { errors: [], conflicts: [], last_sync: '2026-12-18T10:10:00Z' };
      }
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      // 2 pre-sleep transient failures stay silent.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);

      // 3rd run starts just before sleep, crosses TRANSIENT_SYNC_MIN_DURATION_MS, and fails after sleep begins.
      mode = 'in-flight';
      await vi.advanceTimersByTimeAsync(fullSyncRetryDelay(2));
      hoisted.emitPowerState(true);
      inFlightSync.resolve({ errors: [rawDns], conflicts: [], last_sync: null });
      await flushListeners();
      expect(toasts).toHaveLength(0);
      expect(projectSync.backgroundErrorFor).toBeNull();

      // Wake up: streak was reset, so a single DNS error on the first post-wake run still stays quiet.
      mode = 'fail';
      hoisted.emitPowerState(false);
      await vi.advanceTimersByTimeAsync(WAKE_SYNC_SETTLE_MS);
      expect(toasts).toHaveLength(0);
      expect(projectSync.backgroundErrorFor).toBeNull();

      // Recovers cleanly on the next scheduled retry.
      mode = 'clean';
      await vi.advanceTimersByTimeAsync(fullSyncRetryDelay(4));
      expect(toasts).toHaveLength(0);
      expect(projectSync.lastSyncAt).toBe('2026-12-18T10:10:00Z');
    } finally {
      inFlightSync.resolve({ errors: [], conflicts: [], last_sync: null });
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      teardown();
    }
  });

  it('[regression] honors initial suspended state from get_system_power_state until wake settles', async () => {
    projectState.dirPath = '/proj';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'get_system_power_state') return { suspended: true };
      if (cmd === 'sync_now') return { errors: [], conflicts: [], last_sync: '2026-12-18T10:12:00Z' };
      return undefined;
    });
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);

      hoisted.emitPowerState(false);
      await vi.advanceTimersByTimeAsync(WAKE_SYNC_SETTLE_MS - 1);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(hoisted.invoke).toHaveBeenCalledWith('sync_now', { projectDir: '/proj' });
    } finally {
      teardown();
    }
  });

  it('[regression] settles after a cross-platform wall-clock sleep jump and resets stale failure streaks', async () => {
    projectState.dirPath = '/proj';
    const rawDns =
      'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_sync_config') return { enabled: true };
      if (cmd === 'get_system_power_state') return { suspended: false };
      if (cmd === 'sync_now') return { errors: [rawDns], conflicts: [], last_sync: null };
      return undefined;
    });
    const toasts: string[] = [];
    const onError = (e: Event) => toasts.push((e as CustomEvent<{ message: string }>).detail.message);
    window.addEventListener('novelist-operation-error', onError);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const teardown = useAppLifecycle(ctx());
    try {
      await flushListeners();
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(AUTO_SYNC_RETRY_MS);
      expect(toasts).toHaveLength(0);

      // Simulate a 10-minute OS sleep wall-clock jump (exceeds SLEEP_CLOCK_JUMP_MS).
      hoisted.invoke.mockClear();
      vi.setSystemTime(Date.now() + Math.max(SLEEP_CLOCK_JUMP_MS, 10 * 60_000));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(WAKE_SYNC_SETTLE_MS - 1);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(0);

      // Settled wake sync runs once and starts from streak=1 (no toast).
      await vi.advanceTimersByTimeAsync(1);
      expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === 'sync_now')).toHaveLength(1);
      expect(toasts).toHaveLength(0);
    } finally {
      window.removeEventListener('novelist-operation-error', onError);
      warnSpy.mockRestore();
      teardown();
    }
  });
});
