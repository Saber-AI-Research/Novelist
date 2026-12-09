import { commands, type ConflictResolution, type SyncStatus } from '$lib/ipc/commands';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore, getEditorView } from '$lib/stores/tabs.svelte';
import { uiStore } from '$lib/stores/ui.svelte';
import { pluginDocumentSessions } from '$lib/services/plugin-document-sessions';
import { flushProjectSwitch } from '$lib/services/project-switch-coordinator';
import { t } from '$lib/i18n';
import { syncedCleanly } from '$lib/services/cloud-sync-status';

import { projectSync, markSynced } from '$lib/stores/project-sync.svelte';

class ExternalConflictPending extends Error {}

async function flushSyncWrites(dir: string): Promise<void> {
  if (tabsStore.panes.some(pane => pane.tabs.some(tab => getEditorView(tab.id)?.composing))) {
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
  await pluginDocumentSessions.settled();
}

/** Preserve the latest editor/draft bytes before either conflict version wins. */
export async function resolveProjectSyncConflict(dir: string, path: string, resolution: ConflictResolution): Promise<string | null> {
  if (projectStore.dirPath !== dir || projectSync.busy) throw new Error(t('sync.action.incomplete'));
  projectSync.projectDir = dir;
  projectSync.busy = true;
  try {
    await flushSyncWrites(dir);
    if (projectStore.dirPath !== dir) throw new Error(t('sync.action.incomplete'));
    const result = await commands.resolveSyncConflict(dir, path, resolution);
    if (result.status === 'error') throw new Error(result.error);
    if (
      resolution === 'keep_remote'
      && typeof commands.readFile === 'function'
      && typeof tabsStore.findAllByPath === 'function'
      && typeof tabsStore.reloadContent === 'function'
    ) {
      const fullPath = `${dir.replace(/[/\\]+$/, '')}/${path}`;
      const openTabs = tabsStore.findAllByPath(fullPath);
      if (openTabs.length > 0) {
        const disk = await commands.readFile(fullPath);
        if (disk.status === 'ok') {
          for (const tab of openTabs) tabsStore.reloadContent(tab.id, disk.data);
        }
      }
    }
    if (projectStore.dirPath === dir) {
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
      }
    }
    // Reconcile a downloaded winner even if the subsequent re-sync fails.
    window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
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
      openSyncSettings();
      return;
    }
    if (!navigator.onLine) throw new Error(t('sync.action.offline'));
    const result = await commands.syncNow(dir);
    if (!stillCurrent()) return;
    if (result.status === 'error') throw new Error(result.error);
    projectSync.lastStatus = result.data;
    options.onResult?.(result.data);
    // Partial downloads also need the normal editor/sidebar reconciliation.
    window.dispatchEvent(new CustomEvent('novelist-sync-completed', {
      detail: { source: 'manual', projectDir: dir },
    }));
    if (result.data.conflicts.length) {
      openSyncSettings();
      // The destination already explains the conflict and offers recovery.
      // A second floating error would cover its tabs/actions on the phone.
      projectSync.outcome = 'error';
      return;
    }
    if (result.data.adoptable_project_id) openSyncSettings();
    if (result.data.errors.length) throw new Error(result.data.errors.join('\n'));
    if (result.data.in_progress || !syncedCleanly(result.data)) {
      openSyncSettings();
      throw new Error(t('sync.action.incomplete'));
    }
    projectSync.outcome = 'success';
    markSynced(dir, result.data.last_sync);
    if (projectSync.backgroundErrorFor === dir) {
      projectSync.backgroundErrorFor = null;
      projectSync.backgroundError = '';
    }
  } catch (error) {
    if (stillCurrent()) {
      projectSync.outcome = 'error';
      if (error instanceof ExternalConflictPending) return;
      window.dispatchEvent(new CustomEvent('novelist-operation-error', {
        detail: { message: t('sync.action.failed', { error: error instanceof Error ? error.message : String(error) }) },
      }));
    }
  } finally {
    projectSync.busy = false;
  }
}
