import { invoke } from '@tauri-apps/api/core';
import { pathStartsWithChild } from '$lib/utils/path';
import { confirmUnsavedChanges } from '$lib/composables/unsaved-prompt.svelte';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore, getEditorView } from '$lib/stores/tabs.svelte';
import { platform } from '$lib/stores/platform.svelte';
import { flushProjectSwitch } from '$lib/services/project-switch-coordinator';
import { pluginDocumentSessions } from '$lib/services/plugin-document-sessions';

export type AppLifecycleContext = {
  t: (key: string, params?: Record<string, string | number>) => string;
  /** Returns true when App.svelte's own Cmd+W tab-close handler is mid-flight; suppresses native close. */
  isClosingTab: () => boolean;
  /**
   * Save every eligible dirty tab through the auto-save service (skips
   * conflicted, deleted and still-composing tabs). Used by the mobile
   * edit debounce and the background flush.
   */
  saveDirtyTabs: () => Promise<void>;
};

/** Idle time after the last edit before a mobile auto-save runs. */
export const MOBILE_AUTOSAVE_DEBOUNCE_MS = 400;
/** Upper bound for an IME composition to settle after a background blur. */
const COMPOSITION_SETTLE_TIMEOUT_MS = 150;

/**
 * Sets up long-lived app-lifecycle behaviors:
 *  - WebDAV auto-sync timer (reads get_sync_config for the currently-open project)
 *  - onCloseRequested prompt for unsaved changes
 *  - beforeunload final sync attempt
 *  - mobile: debounced auto-save after edits, a best-effort flush (dirty
 *    tabs, draft notes, plugin document writes, then WebDAV sync) when the
 *    app is backgrounded, and a sync when it returns to the foreground
 *
 * The background flush is best effort: the OS may suspend or kill the
 * WebView before an async write finishes, so it never replaces the
 * debounced auto-save that keeps the on-disk copy current while editing.
 *
 * Returns a teardown function for the onMount cleanup block.
 */
export function useAppLifecycle(ctx: AppLifecycleContext): () => void {
  let unlistenCloseRequested: (() => void) | null = null;
  let syncIntervalId: number | undefined;
  let syncRealtimeTimer: number | undefined;
  let syncInFlight: Promise<void> | null = null;
  let syncQueuedFor: string | null = null;
  let editorInFlight: Promise<void> | null = null;
  let editorRetryTimer: number | undefined;
  const editorQueue = new Map<string, Set<string>>();
  let syncTimerGeneration = 0;
  let lifecycleDisposed = false;
  /** WebDAV sync enabled for the open project (read with the timer config). */
  let syncEnabledFor: string | null = null;
  function clearSyncTimer() {
    syncTimerGeneration++;
    syncEnabledFor = null;
    syncQueuedFor = null;
    editorQueue.clear();
    window.clearTimeout(editorRetryTimer);
    editorRetryTimer = undefined;
    clearInterval(syncIntervalId);
    syncIntervalId = undefined;
  }

  async function configureSyncTimer(dirPath: string) {
    clearSyncTimer();
    const generation = syncTimerGeneration;
    try {
      const config = await invoke('get_sync_config', { projectDir: dirPath }) as {
        enabled: boolean;
        interval_minutes: number;
      };
      if (lifecycleDisposed || generation !== syncTimerGeneration) return;
      if (config.enabled) syncEnabledFor = dirPath;
      if (config.enabled && config.interval_minutes > 0) {
        syncIntervalId = setInterval(async () => {
          if (lifecycleDisposed || projectStore.dirPath !== dirPath) return;
          if (document.visibilityState === 'visible') {
            // Each visible split pane receives text updates independently of
            // long project discovery. The full scan still discovers every file.
            const visible = (tabsStore.panes ?? []).map(p =>
              p.tabs.find(tab => tab.id === p.activeTabId)?.filePath);
            if (tabsStore.activeTab?.filePath) visible.push(tabsStore.activeTab.filePath);
            syncEditorPaths(dirPath, visible.filter((p): p is string => !!p));
            syncIfEnabled(dirPath);
          }
        }, 1_000);
      }
    } catch {
      // Sync not configured — that's fine.
    }
  }

  // Re-read sync config whenever the open project changes. At cold start the
  // welcome screen is shown (dirPath === null), so a single up-front call would
  // never start the timer once a project is later opened/switched. `$effect.root`
  // lets us own a reactive effect from this onMount-invoked composable.
  const disposeSyncEffect = $effect.root(() => {
    $effect(() => {
      const dirPath = projectStore.dirPath;
      clearSyncTimer();
      if (dirPath) void configureSyncTimer(dirPath);
    });
  });

  // Account/project linking or the WebDAV form changed this project's sync
  // config: re-arm the timer without reopening the project.
  function handleSyncConfigChanged(event: Event) {
    const projectDir = (event as CustomEvent<{ projectDir?: string }>).detail?.projectDir;
    const dirPath = projectStore.dirPath;
    if (!dirPath || projectDir !== dirPath) return;
    void configureSyncTimer(dirPath);
  }
  window.addEventListener('novelist-sync-config-changed', handleSyncConfigChanged);
  function handleWebdavConnectionChanged() {
    const dirPath = projectStore.dirPath;
    if (dirPath) void configureSyncTimer(dirPath);
  }
  window.addEventListener('novelist-webdav-connection-changed', handleWebdavConnectionChanged);
  // Edits made offline reach the remote as soon as the device reconnects.
  function handleOnline() { syncIfEnabled(projectStore.dirPath); }
  window.addEventListener('online', handleOnline);

  // Window close (Cmd+Q or title-bar close button).
  // If there are unsaved files, prompt the user before closing. Cmd+W also
  // triggers this on macOS — `isClosingTab()` guards against double-prompting.
  // `closeConfirmed` latches after a successful prompt so re-entry (destroy()
  // on macOS, or another Cmd+Q) doesn't re-show the dialog. Mobile apps have
  // no close request: the OS backgrounds/kills them (see the flush below).
  let closeConfirmed = false;
  if (!platform.isMobile) {
    try {
      getCurrentWindow().onCloseRequested(async (event) => {
        if (ctx.isClosingTab()) {
          event.preventDefault();
          return;
        }
        if (closeConfirmed) return;

        const dirty = tabsStore.dirtyTabs;
        if (dirty.length > 0) {
          event.preventDefault();
          try {
            const names = dirty.map(dt => dt.fileName).join(', ');
            const choice = await confirmUnsavedChanges({
              fileNames: names,
              saveLabel: ctx.t('dialog.save'),
            });
            if (choice === 'cancel') return;
            if (choice === 'save') {
              const saved = await tabsStore.saveAllDirty();
              if (!saved) return;
            }
            closeConfirmed = true;
            await getCurrentWindow().destroy();
          } catch (e) {
            console.error('[lifecycle] close-request handling failed:', e);
          }
        }
      }).then(fn => { unlistenCloseRequested = fn; }).catch((e) => {
        console.error('[lifecycle] failed to register close handler:', e);
      });
    } catch (e) {
      console.error('[lifecycle] close handler setup failed:', e);
    }
  }

  const disposeMobile = wireMobileLifecycle();

  function syncIfEnabled(dirPath: string | null, queueIfBusy = false) {
    if (lifecycleDisposed || !dirPath || syncEnabledFor !== dirPath || !navigator.onLine) return;
    if (syncInFlight) {
      if (queueIfBusy) syncQueuedFor = dirPath;
      return;
    }
    syncInFlight = invoke('sync_now', { projectDir: dirPath })
      .then(() => {
        window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
      })
      .catch((e) => console.error('Background sync failed:', e))
      .finally(() => {
        syncInFlight = null;
        const queued = syncQueuedFor;
        syncQueuedFor = null;
        if (queued) syncIfEnabled(queued);
      });
  }

  /** Native per-project locking remains authoritative across both commands. */
  function syncEditorPaths(dirPath: string | null, files: string[]) {
    if (lifecycleDisposed || !dirPath || syncEnabledFor !== dirPath || !navigator.onLine) return;
    const prefix = dirPath.replaceAll('\\', '/').replace(/[/]$/, '') + '/';
    const queued = editorQueue.get(dirPath) ?? new Set<string>();
    for (const file of files) {
      const normalized = file.replaceAll('\\', '/');
      if (normalized.startsWith(prefix)) queued.add(normalized.slice(prefix.length));
    }
    if (!queued.size) return;
    editorQueue.set(dirPath, queued);
    drainEditorQueue();
  }

  function drainEditorQueue() {
    if (lifecycleDisposed || editorInFlight || editorRetryTimer !== undefined) return;
    const next = editorQueue.entries().next().value;
    if (!next) return;
    const [dirPath, queued] = next;
    const paths = [...queued].slice(0, 32);
    for (const path of paths) queued.delete(path);
    if (!queued.size) editorQueue.delete(dirPath);
    if (syncEnabledFor !== dirPath || projectStore.dirPath !== dirPath) {
      drainEditorQueue();
      return;
    }
    let retry = false;
    function retainFailedPaths(failed: string[]) {
      if (!failed.length || lifecycleDisposed || syncEnabledFor !== dirPath || projectStore.dirPath !== dirPath) return;
      const pending = editorQueue.get(dirPath) ?? new Set<string>();
      for (const path of failed) pending.add(path);
      editorQueue.set(dirPath, pending);
      retry = true;
    }
    editorInFlight = invoke<{ files_downloaded: number; errors: string[]; conflicts?: string[] }>(
      'sync_editor_files', { projectDir: dirPath, paths },
    ).then(result => {
      if (!lifecycleDisposed && result?.files_downloaded > 0)
        window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
      if (result?.errors?.length) {
        console.error('Editor sync failed:', result.errors);
        const conflicts = new Set(result.conflicts ?? []);
        // Per-path read failures are returned in SyncStatus, not rejected IPC.
        // Keep retrying saved paths while leaving conflicts to explicit review.
        retainFailedPaths(paths.filter(path => !conflicts.has(path)));
      }
    }).catch(e => {
      console.error('Editor sync failed:', e);
      // A failed save on a background tab must not disappear from the queue.
      // One-second backoff avoids a rejected-promise busy loop.
      retainFailedPaths(paths);
    }).finally(() => {
      editorInFlight = null;
      if (retry && !lifecycleDisposed) {
        editorRetryTimer = window.setTimeout(() => {
          editorRetryTimer = undefined;
          drainEditorQueue();
        }, 1_000);
      } else {
        drainEditorQueue();
      }
    });
  }

  function handleFileSaved(event: Event) {
    const filePath = (event as CustomEvent<{ filePath?: string }>).detail?.filePath;
    if (!filePath || !projectStore.dirPath || !pathStartsWithChild(filePath, projectStore.dirPath)) return;
    const dirPath = projectStore.dirPath;
    syncEditorPaths(dirPath, [filePath]);
    if (syncRealtimeTimer) clearTimeout(syncRealtimeTimer);
    syncRealtimeTimer = setTimeout(() => {
      syncRealtimeTimer = undefined;
      syncIfEnabled(projectStore.dirPath, true);
    }, 100);
  }
  window.addEventListener('novelist-file-saved', handleFileSaved);


  /**
   * Mobile persistence: debounce an auto-save after edits (typing, dictation
   * and IME commits all emit `input` / composition-end), and flush on
   * background. There is no file watcher on mobile; external changes are
   * picked up by the resume rescan in app-events.
   */
  function wireMobileLifecycle(): () => void {
    let debounceTimer: number | undefined;
    let flushing: Promise<void> | null = null;

    const scheduleSave = () => {
      if (!platform.isMobile && (!syncEnabledFor || syncEnabledFor !== projectStore.dirPath)) return;
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined;
        void ctx.saveDirtyTabs();
      }, MOBILE_AUTOSAVE_DEBOUNCE_MS);
    };

    // A tab turning dirty (editor, canvas/kanban, plugin documents) also
    // schedules a save; `input` covers every later keystroke.
    const disposeDirtyEffect = $effect.root(() => {
      $effect(() => {
        if (tabsStore.dirtyTabs.length > 0) scheduleSave();
      });
    });

    /**
     * Blur a composing editor so the IME commits its text, then wait for the
     * guard to settle; auto-save skips tabs that are still composing.
     */
    async function commitActiveComposition(): Promise<void> {
      const tab = tabsStore.activeTab;
      const view = tab ? getEditorView(tab.id) : undefined;
      if (!tab || !view || !tabsStore.isTabImeComposing(tab.id)) return;
      // Executor form (not Promise.withResolvers): iOS 16 WKWebView lacks it.
      const settled = new Promise<void>((resolve) => {
        const done = () => { window.removeEventListener('novelist-composition-end', done); resolve(); };
        window.addEventListener('novelist-composition-end', done);
        window.setTimeout(done, COMPOSITION_SETTLE_TIMEOUT_MS);
      });
      view.contentDOM.blur();
      await settled;
    }

    function flushForBackground(): Promise<void> {
      window.clearTimeout(debounceTimer);
      debounceTimer = undefined;
      flushing ??= (async () => {
        const dirPath = projectStore.dirPath;
        try {
          await commitActiveComposition();
          await ctx.saveDirtyTabs();
          await flushProjectSwitch(dirPath, dirPath);
          await pluginDocumentSessions.settled();
        } catch (e) {
          console.error('[lifecycle] background flush failed:', e);
        }
        syncIfEnabled(dirPath);
      })().finally(() => { flushing = null; });
      return flushing;
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        void flushForBackground();
      } else {
        // Pull remote changes for synced projects; the resume rescan in
        // app-events reloads any open file the sync rewrote.
        syncIfEnabled(projectStore.dirPath);
      }
    };
    const handlePageHide = () => { void flushForBackground(); };

    document.addEventListener('input', scheduleSave, true);
    window.addEventListener('novelist-composition-end', scheduleSave);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      clearTimeout(debounceTimer);
      disposeDirtyEffect();
      document.removeEventListener('input', scheduleSave, true);
      window.removeEventListener('novelist-composition-end', scheduleSave);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }

  // Final sync attempt on app close.
  function handleBeforeUnload() {
    if (projectStore.dirPath) {
      invoke('sync_now', { projectDir: projectStore.dirPath }).catch(() => {});
    }
  }
  window.addEventListener('beforeunload', handleBeforeUnload);

  return () => {
    lifecycleDisposed = true;
    unlistenCloseRequested?.();
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.removeEventListener('novelist-file-saved', handleFileSaved);
    window.removeEventListener('novelist-sync-config-changed', handleSyncConfigChanged);
    window.removeEventListener('novelist-webdav-connection-changed', handleWebdavConnectionChanged);
    window.removeEventListener('online', handleOnline);
    clearTimeout(syncRealtimeTimer);
    syncRealtimeTimer = undefined;
    clearSyncTimer();
    disposeSyncEffect();
    editorQueue.clear();
    disposeMobile();
  };
}
