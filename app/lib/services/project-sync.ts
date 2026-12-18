import { commands, type ConflictResolution, type SyncStatus } from '$lib/ipc/commands';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore } from '$lib/stores/tabs.svelte';
import { uiStore } from '$lib/stores/ui.svelte';
import { flushProjectSwitch } from '$lib/services/project-switch-coordinator';
import { t } from '$lib/i18n';
import { syncedCleanly } from '$lib/services/cloud-sync-status';
import { formatSyncError } from '$lib/utils/sync-error';
import { clearOperationError, notifyOperationError, SYNC_ERROR_SOURCE } from '$lib/services/operation-error';

import { projectSync, markSynced } from '$lib/stores/project-sync.svelte';

class ExternalConflictPending extends Error {}

async function flushSyncWrites(dir: string): Promise<void> {
  if (tabsStore.panes.some(pane => pane.tabs.some(tab => tabsStore.isTabImeComposing(tab.id)))) {
    throw new Error(t('sync.action.composing'));
  }
  if (tabsStore.panes.some(pane => pane.tabs.some(tab => tab.externalConflict))) {
    window.dispatchEvent(new CustomEvent('novelist-review-external-conflicts'));
    throw new ExternalConflictPending(t('conflict.saveBlocked'));
  }
  if (!await tabsStore.saveAllDirty()) {
    // A conditional save may discover a conflict before notify/poll does.
    if (tabsStore.panes.some(pane => pane.tabs.some(tab => tab.externalConflict))) {
      throw new ExternalConflictPending(t('conflict.saveBlocked'));
    }
    throw new Error(t('sync.action.saveFailed'));
  }
  await flushProjectSwitch(dir, dir);
}

/** Preserve the latest editor/draft bytes before either conflict version wins. */
export async function resolveProjectSyncConflict(dir: string, path: string, resolution: ConflictResolution): Promise<string | null> {
  if (projectStore.dirPath !== dir || projectSync.busy) throw new Error(t('sync.action.incomplete'));
  const generation = projectStore.generation;
  const stillCurrent = () => projectStore.dirPath === dir && projectStore.generation === generation;
  projectSync.projectDir = dir;
  projectSync.busy = true;
  try {
    await flushSyncWrites(dir);
    if (!stillCurrent()) throw new Error(t('sync.action.incomplete'));
    const result = await commands.resolveSyncConflict(dir, path, resolution);
    if (result.status === 'error') throw new Error(result.error);
    let deferredPath: string | undefined;
    if (stillCurrent() && resolution === 'keep_remote') {
      const fullPath = `${dir.replace(/[/\\]+$/, '')}/${path}`;
      const before = tabsStore.findAllByPath(fullPath).map(tab => ({
        id: tab.id, version: tab.version, content: tab.content,
      }));
      if (before.length > 0) {
        const disk = await commands.readFile(fullPath);
        if (stillCurrent() && disk.status === 'ok') {
          // Typing, an IME commit or another reload may have happened while
          // the server or disk was busy. Reconcile through the watcher then.
          const owners = tabsStore.findAllByPath(fullPath);
          const changed = owners.some(tab => tab.isDirty || tab.externalConflict
            || tabsStore.isTabImeComposing(tab.id)
            || !before.some(old => old.id === tab.id && old.version === tab.version && old.content === tab.content));
          if (changed) {
            deferredPath = fullPath;
          } else {
            for (const tab of owners) tabsStore.reloadContent(tab.id, disk.data);
          }
        }
      }
    }
    if (stillCurrent()) {
      const prev = projectSync.projectDir === dir ? projectSync.lastStatus : null;
      if (prev) {
        const prefix = `Sync ${path}:`;
        const conflicts = prev.conflicts.filter(item => item !== path);
        const errors = prev.errors.filter(error => !error.startsWith(prefix));
        projectSync.lastStatus = (conflicts.length || errors.length || prev.adoptable_project_id)
          ? { ...prev, conflicts, errors }
          : null;
      } else {
        projectSync.lastStatus = null;
      }
      if (!projectSync.lastStatus) {
        if (projectSync.backgroundErrorFor === dir) {
          projectSync.backgroundErrorFor = null;
          projectSync.backgroundError = '';
        }
        if (projectSync.outcome === 'error') projectSync.outcome = 'idle';
        clearOperationError(SYNC_ERROR_SOURCE);
      }
    }
    // Reconcile a downloaded winner even if the subsequent re-sync fails.
    if (stillCurrent()) {
      window.dispatchEvent(new CustomEvent('novelist-sync-completed', { detail: { projectDir: dir, deferredPath } }));
    }
    return result.data;
  } finally {
    projectSync.busy = false;
  }
}

export async function syncCurrentProject(options: { onResult?: (status: SyncStatus) => void } = {}): Promise<void> {
  const dir = projectStore.dirPath;
  if (!dir || projectSync.busy) return;
  projectSync.projectDir = dir;
  projectSync.busy = true;
  projectSync.outcome = 'idle';
  projectSync.flashFor = null;
  projectSync.lastStatus = null;
  const stillCurrent = () => projectStore.dirPath === dir;
  let syncAttempted = false;
  let manualCompletionAnnounced = false;
  try {
    // Never claim the editor is saved while an IME composition is unfinished.
    await flushSyncWrites(dir);
    if (!stillCurrent()) return;
    const config = await commands.getSyncConfig(dir);
    if (config.status === 'error') throw new Error(config.error);
    if (!stillCurrent()) return;
    const openSyncSettings = () => {
      uiStore.syncSettingsPane = config.data.cloud_account || !config.data.webdav_url ? 'cloud' : 'project';
      uiStore.openSettings('sync');
    };
    if (!config.data.enabled) {
      clearOperationError(SYNC_ERROR_SOURCE);
      openSyncSettings();
      return;
    }
    if (!navigator.onLine) throw new Error(t('sync.action.offline'));
    syncAttempted = true;
    const result = await commands.syncNow(dir);
    if (!stillCurrent()) return;
    if (result.status === 'error') throw new Error(result.error);
    projectSync.lastStatus = result.data;
    options.onResult?.(result.data);
    // Partial downloads also need the normal editor/sidebar reconciliation.
    manualCompletionAnnounced = true;
    window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
      detail: { source: 'manual', projectDir: dir },
    }));
    if (result.data.conflicts.length) {
      if (projectSync.backgroundErrorFor === dir) {
        projectSync.backgroundErrorFor = null;
        projectSync.backgroundError = '';
      }
      clearOperationError(SYNC_ERROR_SOURCE);
      openSyncSettings();
      // The destination already explains the conflict and offers recovery.
      // A second floating error would cover its tabs/actions on the phone.
      projectSync.outcome = 'error';
      return;
    }
    if (result.data.adoptable_project_id) {
      uiStore.syncSettingsPane = 'project';
      uiStore.openSettings('sync');
    }
    if (result.data.errors.length) throw new Error(result.data.errors.join('\n'));
    if (result.data.in_progress || !syncedCleanly(result.data)) {
      const incomplete = t('sync.action.incomplete');
      if (result.data.errors.length === 0) {
        projectSync.lastStatus = { ...result.data, errors: [incomplete] };
        options.onResult?.(projectSync.lastStatus);
      }
      if (!result.data.adoptable_project_id) openSyncSettings();
      throw new Error(incomplete);
    }
    projectSync.outcome = 'success';
    markSynced(dir, result.data.last_sync);
    if (projectSync.backgroundErrorFor === dir) {
      projectSync.backgroundErrorFor = null;
      projectSync.backgroundError = '';
    }
    clearOperationError(SYNC_ERROR_SOURCE);
  } catch (error) {
    if (stillCurrent()) {
      if (projectSync.backgroundErrorFor === dir) {
        projectSync.backgroundErrorFor = null;
        projectSync.backgroundError = '';
      }
      projectSync.outcome = 'error';
      if (error instanceof ExternalConflictPending) return;
      const raw = error instanceof Error ? error.message : String(error);
      if (projectSync.lastStatus === null) {
        projectSync.lastStatus = {
          last_sync: projectSync.lastSyncFor === dir ? projectSync.lastSyncAt : null,
          files_uploaded: 0,
          files_downloaded: 0,
          errors: [raw],
          conflicts: [],
          in_progress: false,
          adoptable_project_id: null,
        };
        options.onResult?.(projectSync.lastStatus);
      }
      if (syncAttempted && !manualCompletionAnnounced) {
        window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
          detail: { source: 'manual', projectDir: dir },
        }));
      }
      notifyOperationError(
        t('sync.action.failed', { error: formatSyncError(raw, t) }),
        SYNC_ERROR_SOURCE,
      );
    }
  } finally {
    projectSync.busy = false;
  }
}
