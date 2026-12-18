import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  project: { dirPath: '/project' as string | null, generation: 1 },
  tab: { id: 'chapter', externalConflict: false },
  save: vi.fn(), flush: vi.fn(), view: vi.fn(),
  readFile: vi.fn(), findAllByPath: vi.fn(() => [] as { id: string }[]), reloadContent: vi.fn(),
  config: vi.fn(), sync: vi.fn(), resolve: vi.fn(), settings: vi.fn(),
  ui: { syncSettingsPane: 'cloud' as 'cloud' | 'project' | 'account' },
}));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: mocks.project }));
vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: {
    panes: [{ tabs: [mocks.tab] }],
    saveAllDirty: mocks.save,
    findAllByPath: mocks.findAllByPath,
    reloadContent: mocks.reloadContent,
    isTabImeComposing: (id: string) => !!mocks.view(id)?.composing,
  },
}));
vi.mock('$lib/stores/ui.svelte', () => ({
  uiStore: {
    get syncSettingsPane() { return mocks.ui.syncSettingsPane; },
    set syncSettingsPane(pane: 'cloud' | 'project' | 'account') { mocks.ui.syncSettingsPane = pane; },
    openSettings: mocks.settings,
  },
}));
vi.mock('$lib/ipc/commands', () => ({
  commands: {
    getSyncConfig: mocks.config,
    syncNow: mocks.sync,
    resolveSyncConflict: mocks.resolve,
    readFile: mocks.readFile,
  },
}));
vi.mock('$lib/services/project-switch-coordinator', () => ({ flushProjectSwitch: mocks.flush }));
vi.mock('$lib/i18n', () => ({
  t: (key: string, params?: Record<string, string | number>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));

import { syncCurrentProject, resolveProjectSyncConflict } from '$lib/services/project-sync';
import { projectSync } from '$lib/stores/project-sync.svelte';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.project.dirPath = '/project';
  mocks.tab.externalConflict = false;
  mocks.ui.syncSettingsPane = 'cloud';
  Object.assign(projectSync, {
    projectDir: null,
    busy: false,
    outcome: 'idle',
    lastStatus: null,
    backgroundErrorFor: null,
    backgroundError: '',
    flashFor: null,
    lastSyncFor: null,
    lastSyncAt: null,
  });
  mocks.save.mockResolvedValue(true);
  mocks.flush.mockResolvedValue(undefined);
  mocks.config.mockResolvedValue({ status: 'ok', data: { enabled: true } });
  mocks.sync.mockResolvedValue({ status: 'ok', data: {
    last_sync: '2026-11-05T12:00:00Z', errors: [], conflicts: [], in_progress: false,
  } });
  mocks.resolve.mockResolvedValue({ status: 'ok', data: 'chapter.remote-copy.md' });
});

describe('[regression] conflict resolution write barriers', () => {
  it('saves before resolving and reports the preserved copy', async () => {
    const order: string[] = [];
    mocks.save.mockImplementation(async () => { order.push('save'); return true; });
    mocks.flush.mockImplementation(async () => { order.push('flush'); });
    mocks.resolve.mockImplementation(async () => { order.push('resolve'); return { status: 'ok', data: 'chapter.remote-copy.md' }; });
    expect(await resolveProjectSyncConflict('/project', 'chapter.md', 'keep_both')).toBe('chapter.remote-copy.md');
    expect(order).toEqual(['save', 'flush', 'resolve']);
    expect(mocks.resolve).toHaveBeenCalledWith('/project', 'chapter.md', 'keep_both');
    expect(projectSync.busy).toBe(false);
  });

  it('preserves both versions when the editor cannot save', async () => {
    mocks.save.mockResolvedValue(false);
    await expect(resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote')).rejects.toThrow('sync.action.saveFailed');
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(projectSync.busy).toBe(false);
  });

  it('does not overwrite during an unfinished composition or after a project switch', async () => {
    mocks.view.mockReturnValue({ composing: true });
    await expect(resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote')).rejects.toThrow('sync.action.composing');
    mocks.view.mockReturnValue(undefined);
    mocks.save.mockImplementation(async () => { mocks.project.dirPath = '/other'; return true; });
    await expect(resolveProjectSyncConflict('/project', 'chapter.md', 'keep_local')).rejects.toThrow('sync.action.incomplete');
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it('surfaces resolution failures and releases busy state for retry', async () => {
    mocks.resolve.mockResolvedValue({ status: 'error', error: 'Remote changed again' });
    await expect(resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote')).rejects.toThrow('Remote changed again');
    expect(projectSync.busy).toBe(false);
  });
});

describe('[regression] manual project sync write barriers', () => {
  it('stops without a duplicate toast when a save discovers a new disk conflict', async () => {
    mocks.save.mockImplementation(async () => { mocks.tab.externalConflict = true; return false; });
    const toast = vi.fn();
    window.addEventListener('novelist-operation-error', toast);
    try {
      await syncCurrentProject();
      expect(mocks.save).toHaveBeenCalledOnce();
      expect(mocks.sync).not.toHaveBeenCalled();
      expect(mocks.flush).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
      expect(projectSync.outcome).toBe('error');
    } finally {
      window.removeEventListener('novelist-operation-error', toast);
    }
  });
  it('opens pending external choices before saving or syncing, without a duplicate toast', async () => {
    mocks.tab.externalConflict = true;
    const review = vi.fn();
    const toast = vi.fn();
    window.addEventListener('novelist-review-external-conflicts', review);
    window.addEventListener('novelist-operation-error', toast);
    try {
      await syncCurrentProject();
      expect(review).toHaveBeenCalledOnce();
      expect(mocks.save).not.toHaveBeenCalled();
      expect(mocks.sync).not.toHaveBeenCalled();
      expect(toast).not.toHaveBeenCalled();
      expect(projectSync.outcome).toBe('error');
    } finally {
      window.removeEventListener('novelist-review-external-conflicts', review);
      window.removeEventListener('novelist-operation-error', toast);
    }
  });

  it('identifies the completed project so scheduled discovery can rest after manual sync', async () => {
    const completed = vi.fn();
    window.addEventListener('novelist-sync-completed', completed);
    try {
      await syncCurrentProject();
      expect(completed).toHaveBeenCalledOnce();
      expect((completed.mock.calls[0][0] as CustomEvent).detail).toEqual({ source: 'manual', projectDir: '/project' });
    } finally {
      window.removeEventListener('novelist-sync-completed', completed);
    }
  });

  it('does not start a remote sync when saving fails', async () => {
    mocks.save.mockResolvedValue(false);
    await syncCurrentProject();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(projectSync.outcome).toBe('error');
    expect(projectSync.busy).toBe(false);
  });

  it('stops before saving while an editor is composing', async () => {
    mocks.view.mockReturnValue({ composing: true });
    await syncCurrentProject();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(projectSync.outcome).toBe('error');
  });

  it('does not upload after a draft flush fails', async () => {
    mocks.flush.mockRejectedValue(new Error('draft could not be written'));
    await syncCurrentProject();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(projectSync.busy).toBe(false);
    expect(projectSync.outcome).toBe('error');
  });

  it('abandons the request if the project changes during saving', async () => {
    mocks.save.mockImplementation(async () => { mocks.project.dirPath = '/other-project'; return true; });
    await syncCurrentProject();
    expect(mocks.sync).not.toHaveBeenCalled();
    expect(mocks.settings).not.toHaveBeenCalled();
    expect(projectSync.busy).toBe(false);
  });

  it('never labels an unfinished sync as successful and populates incomplete errors when errors is empty', async () => {
    const onResult = vi.fn();
    mocks.sync.mockResolvedValue({ status: 'ok', data: { last_sync: null, files_uploaded: 0, files_downloaded: 0, errors: [], conflicts: [], in_progress: true, adoptable_project_id: null } });
    await syncCurrentProject({ onResult });
    expect(projectSync.outcome).toBe('error');
    expect(projectSync.lastStatus?.errors).toEqual(['sync.action.incomplete']);
    expect(onResult).toHaveBeenLastCalledWith(expect.objectContaining({ errors: ['sync.action.incomplete'] }));
    expect(mocks.settings).toHaveBeenCalledWith('sync');
  });

  it('routes adoptable_project_id to the project sync pane even when cloud_account is enabled', async () => {
    mocks.config.mockResolvedValueOnce({ status: 'ok', data: { enabled: true, cloud_account: true, webdav_url: 'https://dav.example.com' } });
    mocks.sync.mockResolvedValueOnce({
      status: 'ok',
      data: {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['Project identity: another device already moved the legacy WebDAV folder'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: 'legacy-proj-id',
      },
    });
    await syncCurrentProject();
    expect(mocks.ui.syncSettingsPane).toBe('project');
    expect(mocks.settings).toHaveBeenCalledWith('sync');
  });

  it('defers a downloaded file when a draft changes during the disk read', async () => {
    const tab = { id: 'tab-chapter', isDirty: false, content: 'old' };
    mocks.findAllByPath.mockReturnValue([tab]);
    mocks.readFile.mockImplementation(async () => {
      tab.isDirty = true;
      tab.content = 'typed while reading';
      return { status: 'ok', data: 'remote' };
    });
    const completed = vi.fn();
    window.addEventListener('novelist-sync-completed', completed, { once: true });
    await resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote');
    expect(mocks.reloadContent).not.toHaveBeenCalled();
    expect(completed.mock.calls[0][0].detail.deferredPath).toBe('/project/chapter.md');
  });

  it('ignores a late read after the same project was reopened', async () => {
    mocks.findAllByPath.mockReturnValue([{ id: 'tab-chapter' }]);
    mocks.readFile.mockImplementation(async () => {
      mocks.project.generation++;
      return { status: 'ok', data: 'stale' };
    });
    await resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote');
    expect(mocks.reloadContent).not.toHaveBeenCalled();
  });

  it('reloads open tabs and clears resolved conflict state after keep_remote', async () => {
    mocks.findAllByPath.mockReturnValue([{ id: 'tab-chapter' }]);
    mocks.readFile.mockResolvedValue({ status: 'ok', data: 'remote body' });
    mocks.resolve.mockResolvedValue({ status: 'ok', data: null });
    projectSync.projectDir = '/project';
    projectSync.outcome = 'error';
    projectSync.backgroundErrorFor = '/project';
    projectSync.backgroundError = '1 conflict';
    projectSync.lastStatus = {
      last_sync: null,
      files_uploaded: 0,
      files_downloaded: 0,
      conflicts: ['chapter.md'],
      errors: ['Sync chapter.md: Conflict: diff'],
      in_progress: false,
      adoptable_project_id: null,
    };

    await resolveProjectSyncConflict('/project', 'chapter.md', 'keep_remote');

    expect(mocks.findAllByPath).toHaveBeenCalledWith('/project/chapter.md');
    expect(mocks.readFile).toHaveBeenCalledWith('/project/chapter.md');
    expect(mocks.reloadContent).toHaveBeenCalledWith('tab-chapter', 'remote body');
    expect(projectSync.lastStatus).toBeNull();
    expect(projectSync.backgroundErrorFor).toBeNull();
    expect(projectSync.backgroundError).toBe('');
    expect(projectSync.outcome).toBe('idle');
  });

  it('localizes raw WebDAV DNS errors, tags sync source, and clears sync toast on clean sync or final conflict resolution', async () => {
    const rawDns = 'Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known';
    mocks.sync.mockResolvedValueOnce({
      status: 'ok',
      data: { last_sync: null, files_uploaded: 0, files_downloaded: 0, errors: [rawDns], conflicts: [], in_progress: false, adoptable_project_id: null },
    });
    const toasts: Array<{ message: string; source?: string }> = [];
    const clears: string[] = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string; source?: string }>).detail);
    const onClear = (e: Event) => clears.push((e as CustomEvent<{ source: string }>).detail.source);
    window.addEventListener('novelist-operation-error', onToast);
    window.addEventListener('novelist-operation-error-clear', onClear);
    try {
      await syncCurrentProject();
      expect(projectSync.outcome).toBe('error');
      expect(toasts).toEqual([{ message: 'sync.action.failed:{"error":"sync.error.networkFailed"}', source: 'sync' }]);
      expect(clears).toEqual([]);

      await syncCurrentProject();
      expect(projectSync.outcome).toBe('success');
      expect(clears).toEqual(['sync']);

      projectSync.projectDir = '/project';
      projectSync.lastStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        conflicts: ['chapter.md'],
        errors: ['Sync chapter.md: Conflict: diff'],
        in_progress: false,
        adoptable_project_id: null,
      };
      await resolveProjectSyncConflict('/project', 'chapter.md', 'keep_both');
      expect(clears).toEqual(['sync', 'sync']);
    } finally {
      window.removeEventListener('novelist-operation-error', onToast);
      window.removeEventListener('novelist-operation-error-clear', onClear);
    }
  });

  it('formats and deduplicates multi-line sync errors once without clobbering lines', async () => {
    mocks.sync.mockResolvedValueOnce({
      status: 'ok',
      data: {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: [
          'WebDAV PROPFIND failed with HTTP 401',
          'WebDAV GET returned 403 Forbidden',
          'Sync ch1.md: File is evicted to iCloud Drive, not deleted; download it locally before syncing',
        ],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      },
    });
    const toasts: Array<{ message: string; source?: string }> = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string; source?: string }>).detail);
    window.addEventListener('novelist-operation-error', onToast);
    try {
      await syncCurrentProject();
      expect(projectSync.outcome).toBe('error');
      expect(toasts).toEqual([
        {
          message: 'sync.action.failed:{"error":"sync.error.authFailed\\nsync.error.icloudEvicted"}',
          source: 'sync',
        },
      ]);
    } finally {
      window.removeEventListener('novelist-operation-error', onToast);
    }
  });

  it('clears stale sync toast and background errors on disabled settings, conflicts, and manual errors', async () => {
    const toasts: Array<{ message: string; source?: string }> = [];
    const clears: string[] = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string; source?: string }>).detail);
    const onClear = (e: Event) => clears.push((e as CustomEvent<{ source: string }>).detail.source);
    window.addEventListener('novelist-operation-error', onToast);
    window.addEventListener('novelist-operation-error-clear', onClear);
    try {
      // 1. Opening Sync Settings for disabled sync clears existing sync toast.
      mocks.config.mockResolvedValueOnce({ status: 'ok', data: { enabled: false } });
      await syncCurrentProject();
      expect(mocks.settings).toHaveBeenCalledWith('sync');
      expect(clears).toEqual(['sync']);
      expect(toasts).toEqual([]);

      // 2. Conflict discovery clears stale backgroundError and floating toast.
      projectSync.backgroundErrorFor = '/project';
      projectSync.backgroundError = 'Network failed earlier';
      mocks.sync.mockResolvedValueOnce({
        status: 'ok',
        data: {
          last_sync: null,
          files_uploaded: 0,
          files_downloaded: 0,
          errors: ['Sync ch1.md: Conflict: diff'],
          conflicts: ['ch1.md'],
          in_progress: false,
          adoptable_project_id: null,
        },
      });
      await syncCurrentProject();
      expect(projectSync.outcome).toBe('error');
      expect(projectSync.backgroundErrorFor).toBeNull();
      expect(projectSync.backgroundError).toBe('');
      expect(clears).toEqual(['sync', 'sync']);
      expect(toasts).toEqual([]);

      // 3. Manual sync failure clears stale backgroundError so it doesn't mask the manual error.
      projectSync.backgroundErrorFor = '/project';
      projectSync.backgroundError = 'Stale background wording';
      mocks.sync.mockResolvedValueOnce({ status: 'error', error: 'WebDAV PUT returned 500 Internal Server Error' });
      await syncCurrentProject();
      expect(projectSync.backgroundErrorFor).toBeNull();
      expect(projectSync.backgroundError).toBe('');
      expect(toasts).toEqual([
        { message: 'sync.action.failed:{"error":"sync.error.httpStatus:{\\"status\\":\\"500\\"}"}', source: 'sync' },
      ]);
    } finally {
      window.removeEventListener('novelist-operation-error', onToast);
      window.removeEventListener('novelist-operation-error-clear', onClear);
    }
  });

  it('populates synthetic lastStatus and emits manual completion after rejected sync_now IPC', async () => {
    projectSync.lastSyncFor = '/project';
    projectSync.lastSyncAt = '2026-12-01T00:00:00Z';
    mocks.sync.mockResolvedValueOnce({
      status: 'error',
      error: 'WebDAV PROPFIND returned 500 Internal Server Error',
    });
    const onResult = vi.fn();
    const observedStatusesAtCompletion: Array<typeof projectSync.lastStatus> = [];
    const completedDetails: Array<{ source?: string; projectDir?: string }> = [];
    const toasts: Array<{ message: string; source?: string }> = [];
    const onCompleted = (e: Event) => {
      observedStatusesAtCompletion.push(projectSync.lastStatus);
      completedDetails.push((e as CustomEvent<{ source?: string; projectDir?: string }>).detail);
    };
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string; source?: string }>).detail);
    window.addEventListener('novelist-sync-completed', onCompleted);
    window.addEventListener('novelist-operation-error', onToast);
    try {
      await syncCurrentProject({ onResult });
      const expectedStatus = {
        last_sync: '2026-12-01T00:00:00Z',
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['WebDAV PROPFIND returned 500 Internal Server Error'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      expect(projectSync.outcome).toBe('error');
      expect(projectSync.lastStatus).toEqual(expectedStatus);
      expect(onResult).toHaveBeenCalledWith(expectedStatus);
      expect(completedDetails).toEqual([{ source: 'manual', projectDir: '/project' }]);
      expect(observedStatusesAtCompletion).toEqual([expectedStatus]);
      expect(toasts).toEqual([
        { message: 'sync.action.failed:{"error":"sync.error.httpStatus:{\\"status\\":\\"500\\"}"}', source: 'sync' },
      ]);
    } finally {
      window.removeEventListener('novelist-sync-completed', onCompleted);
      window.removeEventListener('novelist-operation-error', onToast);
    }
  });

  it('populates synthetic lastStatus without manual completion event when failing before sync_now', async () => {
    const onLineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const onResult = vi.fn();
    const completed = vi.fn();
    const toasts: Array<{ message: string; source?: string }> = [];
    const onToast = (e: Event) => toasts.push((e as CustomEvent<{ message: string; source?: string }>).detail);
    window.addEventListener('novelist-sync-completed', completed);
    window.addEventListener('novelist-operation-error', onToast);
    try {
      await syncCurrentProject({ onResult });
      const expectedStatus = {
        last_sync: null,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: ['sync.action.offline'],
        conflicts: [],
        in_progress: false,
        adoptable_project_id: null,
      };
      expect(mocks.sync).not.toHaveBeenCalled();
      expect(projectSync.outcome).toBe('error');
      expect(projectSync.lastStatus).toEqual(expectedStatus);
      expect(onResult).toHaveBeenCalledWith(expectedStatus);
      expect(completed).not.toHaveBeenCalled();
      expect(toasts).toEqual([
        { message: 'sync.action.failed:{"error":"sync.action.offline"}', source: 'sync' },
      ]);
    } finally {
      onLineSpy.mockRestore();
      window.removeEventListener('novelist-sync-completed', completed);
      window.removeEventListener('novelist-operation-error', onToast);
    }
  });
});
