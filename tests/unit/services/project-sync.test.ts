import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  project: { dirPath: '/project' as string | null, generation: 1 },
  tab: { id: 'chapter', externalConflict: false },
  save: vi.fn(), flush: vi.fn(), view: vi.fn(),
  readFile: vi.fn(), findAllByPath: vi.fn(() => [] as { id: string }[]), reloadContent: vi.fn(),
  config: vi.fn(), sync: vi.fn(), resolve: vi.fn(), settings: vi.fn(),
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
vi.mock('$lib/stores/ui.svelte', () => ({ uiStore: { openSettings: mocks.settings } }));
vi.mock('$lib/ipc/commands', () => ({
  commands: {
    getSyncConfig: mocks.config,
    syncNow: mocks.sync,
    resolveSyncConflict: mocks.resolve,
    readFile: mocks.readFile,
  },
}));
vi.mock('$lib/services/project-switch-coordinator', () => ({ flushProjectSwitch: mocks.flush }));
vi.mock('$lib/i18n', () => ({ t: (key: string) => key }));

import { syncCurrentProject, resolveProjectSyncConflict } from '$lib/services/project-sync';
import { projectSync } from '$lib/stores/project-sync.svelte';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.project.dirPath = '/project';
  mocks.tab.externalConflict = false;
  Object.assign(projectSync, { projectDir: null, busy: false, outcome: 'idle' });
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

  it('never labels an unfinished sync as successful', async () => {
    mocks.sync.mockResolvedValue({ status: 'ok', data: { last_sync: null, errors: [], conflicts: [], in_progress: false } });
    await syncCurrentProject();
    expect(projectSync.outcome).toBe('error');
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
});
