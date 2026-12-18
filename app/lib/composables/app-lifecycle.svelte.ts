import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { SyncStatus } from '$lib/ipc/commands';
import { pathStartsWithChild } from '$lib/utils/path';
import { confirmUnsavedChanges } from '$lib/composables/unsaved-prompt.svelte';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore } from '$lib/stores/tabs.svelte';
import { platform } from '$lib/stores/platform.svelte';
import { flushProjectSwitch } from '$lib/services/project-switch-coordinator';
import { projectSync, markSynced } from '$lib/stores/project-sync.svelte';
import { syncedCleanly } from '$lib/services/cloud-sync-status';
import { formatSyncError, isEncryptionLockedSyncError, isTransientSyncError } from '$lib/utils/sync-error';
import { clearOperationError, notifyOperationError, SYNC_ERROR_SOURCE } from '$lib/services/operation-error';

export { isTransientSyncError };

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

/**
 * Sync cadence, modeled on VS Code's `files.autoSave: "afterDelay"` but
 * deliberately unhurried on the network side (see
 * docs/exec-plans/active/2026-11-30-webdav-sync-reliability.md):
 *
 *   edit ──1 s idle──▶ save to disk ──3 s quiet (≤ 30 s)──▶ upload that file
 *   open document ── checked for remote edits every 15 s (60 s if hidden)
 *   whole project ── every 5 min; after a failure 30 s, 1, 2, 4, then 5 min
 *
 * Leaving the app (background, hide, close) and coming back always flush or
 * check at once, so switching between devices never waits for a timer.
 */
/** Idle time after the last edit before an auto-save runs (VS Code: 1 s). */
export const MOBILE_AUTOSAVE_DEBOUNCE_MS = 1_000;
/** Quiet time after the last save before the saved files are uploaded. */
export const UPLOAD_DELAY_MS = 3_000;
/** While saves keep coming, upload at least this often. */
export const UPLOAD_MAX_WAIT_MS = 30_000;
/** How often the visible open documents are checked for remote edits. */
export const EDITOR_POLL_INTERVAL_MS = 15_000;
/** The same check for a desktop window that is hidden or minimized. */
export const HIDDEN_EDITOR_POLL_MS = 60_000;
/** Coming back to the app re-scans the project at most this often. */
export const FOREGROUND_RESYNC_MIN_MS = 60_000;
/** Recent synced projects the mobile library keeps current. */
export const LIBRARY_SYNC_LIMIT = 3;
/** Upper bound for an IME composition to settle after a background blur. */
const COMPOSITION_SETTLE_TIMEOUT_MS = 150;
/** The automatic whole-project sync runs every five minutes (and on open,
 * reconnect and foreground) instead of keeping a WebDAV tree busy. */
export const AUTO_SYNC_INTERVAL_MS = 5 * 60_000;
/** First retry after an automatic sync that did not finish cleanly. */
export const AUTO_SYNC_RETRY_MS = 30_000;

/** Wait before the next automatic full sync after `failures` in a row:
 * 30 s, 1 min, 2 min, 4 min, then the regular five minutes. A struggling
 * server (timeouts, throttling) is given room to recover instead of being
 * re-scanned every 30 s. */
export function fullSyncRetryDelay(failures: number): number {
  return Math.min(AUTO_SYNC_RETRY_MS * 2 ** Math.max(0, failures - 1), AUTO_SYNC_INTERVAL_MS);
}
/** First editor-sync retry after a failure; doubles per consecutive failure. */
export const EDITOR_RETRY_BASE_MS = 1_000;
/** Longest wait between editor-sync retries, also used straight away for
 * errors that cannot clear without the user (locked encryption, limits). */
export const EDITOR_RETRY_MAX_MS = 60_000;
const PERMANENT_EDITOR_ERRORS = [
  'Project encryption is locked',
  "exceeds the server's 255-byte limit",
  'exceeds its size limit',
];

/** Consecutive automatic syncs that must fail on the network before the
 * failure is shown; a single dropped connection recovers on the next run. */
export const TRANSIENT_SYNC_FAILURES_BEFORE_NOTICE = 3;
/** Minimum elapsed duration across consecutive transient failures before
 * interrupting the writer (prevents rapid reconnect/focus bursts from toasting). */
export const TRANSIENT_SYNC_MIN_DURATION_MS = 60_000;
/** Gap after which an older transient failure streak resets (e.g. after sleep). */
export const TRANSIENT_SYNC_STALE_GAP_MS = AUTO_SYNC_INTERVAL_MS * 2;
/** Wait after an OS `online` event before firing sync so DNS/DHCP settle. */
export const ONLINE_SYNC_SETTLE_MS = 2_000;
/** Wait after OS/display wake or a wall-clock sleep jump so Wi-Fi/DHCP/DNS settle. */
export const WAKE_SYNC_SETTLE_MS = 3_000;
/** Wall-clock gap across a 1 s interval tick that indicates OS sleep or process freeze. */
export const SLEEP_CLOCK_JUMP_MS = 15_000;
export const SYSTEM_POWER_STATE_EVENT = 'system-power-state';

/** Delay before the next editor sync after `failures` consecutive failures. */
export function editorRetryDelay(failures: number, errors: readonly string[] = []): number {
  if (errors.some(error => PERMANENT_EDITOR_ERRORS.some(text => error.includes(text)))) {
    return EDITOR_RETRY_MAX_MS;
  }
  return Math.min(EDITOR_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), EDITOR_RETRY_MAX_MS);
}

/**
 * Sets up long-lived app-lifecycle behaviors:
 *  - WebDAV auto-sync timer (reads get_sync_config for the currently-open project)
 *  - onCloseRequested prompt for unsaved changes
 *  - beforeunload final sync attempt
 *  - mobile: debounced auto-save after edits, a best-effort flush (dirty
 *    tabs, draft notes, then WebDAV sync) when the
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
  let unlistenPowerState: (() => void) | null = null;
  let systemSuspended = false;
  let powerStateQueried = false;
  let powerEventReceived = false;
  let lastPowerTransitionAt = 0;
  let lastIntervalTickAt = 0;
  let syncIntervalId: number | undefined;
  let syncInFlight: Promise<void> | null = null;
  let syncQueuedFor: string | null = null;
  let editorInFlight: Promise<void> | null = null;
  let editorRetryTimer: number | undefined;
  /** Consecutive failed editor syncs; reset by a run without errors. */
  let editorFailures = 0;
  let lastEditorError = '';
  /** Consecutive automatic full syncs that failed on the network. */
  let transientSyncFailures = 0;
  let firstTransientFailureAt = 0;
  let lastTransientFailureAt = 0;
  let onlineSettleTimer: number | undefined;
  let onlineSettleDeadline = 0;
  let wakePollPending = false;
  let onlineTriggeredAt = 0;
  const editorQueue = new Map<string, Set<string>>();
  let syncTimerGeneration = 0;
  let lifecycleDisposed = false;
  /** WebDAV sync enabled for the open project (read with the timer config). */
  let syncEnabledFor: string | null = null;
  let nextFullScanAt = 0;
  /** Consecutive automatic full syncs that did not finish cleanly. */
  let fullSyncFailures = 0;
  let editorRecoveryAttempted = false;
  /** When the last full sync started (throttles foreground re-scans). */
  let lastFullSyncAt = 0;
  /** Next receive check of the open documents. */
  let nextEditorPollAt = 0;
  /** Saved files waiting for their upload, per project. */
  const pendingUploads = new Map<string, Set<string>>();
  let uploadTimer: number | undefined;
  /** When the oldest pending upload was saved (bounds the debounce). */
  let firstPendingUploadAt = 0;
  function clearEditorRetryTimer() {
    window.clearTimeout(editorRetryTimer);
    editorRetryTimer = undefined;
  }
  function clearSyncTimer(flushPending = true) {
    if (flushPending && !lifecycleDisposed && uploadTimer !== undefined && pendingUploads.size > 0) {
      flushPendingUploads();
    }
    syncTimerGeneration++;
    syncEnabledFor = null;
    nextFullScanAt = 0;
    fullSyncFailures = 0;
    editorRecoveryAttempted = false;
    lastFullSyncAt = 0;
    nextEditorPollAt = 0;
    syncQueuedFor = null;
    editorQueue.clear();
    pendingUploads.clear();
    window.clearTimeout(uploadTimer);
    uploadTimer = undefined;
    clearEditorRetryTimer();
    editorFailures = 0;
    lastEditorError = '';
    transientSyncFailures = 0;
    firstTransientFailureAt = 0;
    lastTransientFailureAt = 0;
    lastIntervalTickAt = 0;
    clearInterval(syncIntervalId);
    syncIntervalId = undefined;
  }

  async function configureSyncTimer(dirPath: string) {
    clearSyncTimer();
    const generation = syncTimerGeneration;
    try {
      const config = await invoke('get_sync_config', { projectDir: dirPath }) as {
        enabled: boolean;
      };
      if (lifecycleDisposed || generation !== syncTimerGeneration) return;
      if (!config.enabled) {
        // A disabled project has no background sync left to report on.
        if (projectSync.backgroundErrorFor === dirPath) {
          projectSync.backgroundErrorFor = null;
          projectSync.backgroundError = '';
        }
        if (projectSync.projectDir === dirPath) {
          projectSync.outcome = 'idle';
          projectSync.lastStatus = null;
        }
        clearOperationError(SYNC_ERROR_SOURCE);
        return;
      }
      syncEnabledFor = dirPath;
      if (!powerStateQueried) {
        powerStateQueried = true;
        void Promise.resolve(
          invoke<{ suspended?: boolean } | null>('get_system_power_state'),
        )
          .then((state) => {
            if (!lifecycleDisposed && !powerEventReceived && typeof state?.suspended === 'boolean') {
              applySystemPowerState(state.suspended);
            }
          })
          .catch(() => {});
      }
      lastIntervalTickAt = Date.now();
      // Sync runs whenever it is enabled. `interval_minutes` is only kept
      // for config compatibility; a stored 0 must not stop it. The one-second
      // tick only compares deadlines; network requests follow the cadence
      // documented at the top of this file.
      syncIntervalId = setInterval(async () => {
        if (lifecycleDisposed || projectStore.dirPath !== dirPath) return;
        const now = Date.now();
        const tickGap = lastIntervalTickAt > 0 ? now - lastIntervalTickAt : 0;
        lastIntervalTickAt = now;
        if (systemSuspended) return;
        if (tickGap > SLEEP_CLOCK_JUMP_MS) {
          lastPowerTransitionAt = now;
          scheduleNetworkSettle(WAKE_SYNC_SETTLE_MS, true);
          return;
        }
        if (onlineSettleTimer !== undefined) return;
        const visible = document.visibilityState === 'visible';
        // A backgrounded mobile app is suspended by the OS anyway. A desktop
        // window behind other windows or minimized keeps receiving edits from
        // other devices, at a slower pace: otherwise the next edit here starts
        // from a stale file and both devices' edits collide.
        if (!visible && platform.isMobile) return;
        if (Date.now() >= nextEditorPollAt) {
          nextEditorPollAt = Date.now() + (visible ? EDITOR_POLL_INTERVAL_MS : HIDDEN_EDITOR_POLL_MS);
          syncOpenDocuments(dirPath);
        }
        syncIfEnabled(dirPath, false, true);
      }, 1_000);
    } catch {
      // Sync not configured — that's fine.
    }
  }

  // Re-read sync config whenever the open project changes. At cold start the
  // welcome screen is shown (dirPath === null), so a single up-front call would
  // never start the timer once a project is later opened/switched. `$effect.root`
  // lets us own a reactive effect from this onMount-invoked composable.
  const disposeSyncEffect = $effect.root(() => {
    let observedProjectDir: string | null = null;
    $effect(() => {
      const dirPath = projectStore.dirPath;
      if (observedProjectDir !== null && observedProjectDir !== dirPath) {
        clearOperationError(SYNC_ERROR_SOURCE);
      }
      observedProjectDir = dirPath;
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
    projectSync.lastStatus = null;
    void configureSyncTimer(dirPath);
  }
  window.addEventListener('novelist-sync-config-changed', handleSyncConfigChanged);
  function handleWebdavConnectionChanged() {
    projectSync.lastStatus = null;
    const dirPath = projectStore.dirPath;
    if (dirPath) void configureSyncTimer(dirPath);
  }
  window.addEventListener('novelist-webdav-connection-changed', handleWebdavConnectionChanged);
  function isConflictError(message: string): boolean {
    return /\bConflict:/i.test(message);
  }
  function handleManualSyncCompleted(event: Event) {
    const detail = (event as CustomEvent<{ source?: string; projectDir?: string }>).detail;
    // Editor polls also emit completion. They must never keep extending the
    // full-scan deadline, or newly created remote files would stay invisible.
    if (detail?.source !== 'manual' || detail.projectDir !== projectStore.dirPath) return;
    editorRecoveryAttempted = false;
    const status = projectSync.projectDir === detail.projectDir ? projectSync.lastStatus : null;
    const settled =
      status === null
      || (syncedCleanly(status) && !status.adoptable_project_id)
      || (
        Boolean(status.conflicts?.length)
        && !status.adoptable_project_id
        && (status.errors ?? []).every(isConflictError)
      );
    if (settled) {
      transientSyncFailures = 0;
      firstTransientFailureAt = 0;
      lastTransientFailureAt = 0;
      fullSyncFailures = 0;
      lastFullSyncAt = Date.now();
      nextFullScanAt = Date.now() + AUTO_SYNC_INTERVAL_MS;
    } else {
      fullSyncFailures++;
      lastFullSyncAt = Date.now();
      nextFullScanAt = Date.now() + fullSyncRetryDelay(fullSyncFailures);
    }
  }
  window.addEventListener('novelist-sync-completed', handleManualSyncCompleted);
  function clearOnlineSettleTimer() {
    window.clearTimeout(onlineSettleTimer);
    onlineSettleTimer = undefined;
    onlineSettleDeadline = 0;
    wakePollPending = false;
  }
  function scheduleNetworkSettle(delayMs: number, fromSleepWake = false) {
    if (systemSuspended) return;
    const now = Date.now();
    if (fromSleepWake) {
      transientSyncFailures = 0;
      firstTransientFailureAt = 0;
      lastTransientFailureAt = 0;
      wakePollPending = true;
    }
    const remaining = onlineSettleTimer !== undefined ? Math.max(0, onlineSettleDeadline - now) : 0;
    const waitMs = Math.max(delayMs, remaining);
    const keepWakePoll = wakePollPending;
    clearOnlineSettleTimer();
    clearEditorRetryTimer();
    wakePollPending = keepWakePoll;
    onlineTriggeredAt = now;
    onlineSettleDeadline = now + waitMs;
    onlineSettleTimer = window.setTimeout(() => {
      const shouldPollOpenDocs = wakePollPending;
      onlineSettleTimer = undefined;
      onlineSettleDeadline = 0;
      wakePollPending = false;
      if (lifecycleDisposed || systemSuspended || !navigator.onLine) return;
      editorRecoveryAttempted = false;
      clearEditorRetryTimer();
      if (shouldPollOpenDocs) {
        pollOpenDocumentsNow(projectStore.dirPath);
      }
      drainEditorQueue();
      if (lastFullSyncAt < onlineTriggeredAt) {
        syncIfEnabled(projectStore.dirPath);
      }
      void syncLibraryProjects();
    }, waitMs);
  }
  function applySystemPowerState(suspended: boolean) {
    if (lifecycleDisposed || suspended === systemSuspended) return;
    systemSuspended = suspended;
    lastPowerTransitionAt = Date.now();
    lastIntervalTickAt = lastPowerTransitionAt;
    if (suspended) {
      clearOnlineSettleTimer();
      clearEditorRetryTimer();
    } else {
      scheduleNetworkSettle(WAKE_SYNC_SETTLE_MS, true);
    }
  }
  try {
    Promise.resolve(
      listen<{ suspended?: boolean }>(SYSTEM_POWER_STATE_EVENT, (event) => {
        if (lifecycleDisposed || typeof event.payload?.suspended !== 'boolean') return;
        powerEventReceived = true;
        applySystemPowerState(event.payload.suspended);
      }),
    )
      .then((fn) => {
        if (lifecycleDisposed) fn();
        else unlistenPowerState = fn;
      })
      .catch(() => {});
  } catch {
    // Non-Tauri unit test environments may omit event listener mocks.
  }
  // Edits made offline reach the remote as soon as the device reconnects,
  // waiting briefly so OS DHCP/DNS resolvers settle before WebDAV fires.
  function handleOnline() {
    if (systemSuspended) return;
    scheduleNetworkSettle(ONLINE_SYNC_SETTLE_MS, false);
  }
  function handleOffline() {
    clearOnlineSettleTimer();
  }
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);

  // Window close (Cmd+Q or title-bar close button).
  // If there are unsaved files, prompt the user before closing. Cmd+W also
  // triggers this on macOS — `isClosingTab()` guards against double-prompting.
  // `closeConfirmed` latches after a successful prompt so re-entry (destroy()
  // on macOS, or another Cmd+Q) doesn't re-show the dialog. Mobile apps have
  // no close request: the OS backgrounds/kills them (see the flush below).
  async function waitPendingSyncBeforeClose(): Promise<void> {
    clearOnlineSettleTimer();
    clearEditorRetryTimer();
    if (pendingUploads.size > 0) flushPendingUploads();
    if (editorQueue.size > 0) drainEditorQueue();
    if (editorInFlight) {
      await Promise.race([
        editorInFlight,
        new Promise<void>((resolve) => window.setTimeout(resolve, 3_000)),
      ]);
    }
  }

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
              await waitPendingSyncBeforeClose();
            }
            closeConfirmed = true;
            await getCurrentWindow().destroy();
          } catch (e) {
            console.error('[lifecycle] close-request handling failed:', e);
          }
        } else if (pendingUploads.size > 0 || editorQueue.size > 0 || editorInFlight !== null) {
          event.preventDefault();
          try {
            await waitPendingSyncBeforeClose();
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

  function syncIfEnabled(dirPath: string | null, queueIfBusy = false, scheduled = false): boolean {
    if (lifecycleDisposed || systemSuspended || !dirPath || syncEnabledFor !== dirPath || !navigator.onLine || onlineSettleTimer !== undefined) return false;
    // The manual action owns the save/flush/sync sequence until it completes.
    if (projectSync.busy && projectSync.projectDir === dirPath) return false;
    if (scheduled && Date.now() < nextFullScanAt) return false;
    if (syncInFlight) {
      if (queueIfBusy) syncQueuedFor = dirPath;
      return false;
    }
    let clean = false;
    let conflictsOnly = false;
    const startedAt = Date.now();
    lastFullSyncAt = startedAt;
    // Pending uploads stay queued: they use the editor lane, which keeps
    // working while discovery fails (a stalled PROPFIND must not hold back a
    // chapter that was just saved).
    syncInFlight = invoke<BackgroundSyncResult>('sync_now', { projectDir: dirPath })
      .then((result) => {
        window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
        if (!lifecycleDisposed && projectStore.dirPath === dirPath && result) {
          projectSync.projectDir = dirPath;
          projectSync.lastStatus = {
            last_sync: result.last_sync ?? null,
            files_uploaded: result.files_uploaded ?? 0,
            files_downloaded: result.files_downloaded ?? 0,
            errors: result.errors ?? [],
            in_progress: Boolean(result.in_progress),
            adoptable_project_id: result.adoptable_project_id ?? null,
            conflicts: result.conflicts ?? [],
          };
        }
        const problem = backgroundSyncProblem(result);
        const sleepInterrupted =
          problem !== null
          && isTransientSyncError(problem)
          && (systemSuspended || startedAt < lastPowerTransitionAt);
        clean = !problem && !result?.in_progress;
        conflictsOnly = Boolean(result?.conflicts?.length)
          && !result?.adoptable_project_id
          && (result?.errors ?? []).every(isConflictError);
        if (sleepInterrupted) {
          console.warn('Background sync interrupted around sleep/wake, retrying later:', problem);
        } else if (problem !== null || !result?.in_progress) {
          reportBackgroundSync(dirPath, problem);
        }
        if (clean && !lifecycleDisposed && projectStore.dirPath === dirPath) {
          markSynced(dirPath, result?.last_sync ?? null);
          if (projectSync.outcome === 'error') projectSync.outcome = 'idle';
        }
      })
      .catch((e) => {
        const raw = e instanceof Error ? e.message : String(e);
        if (isTransientSyncError(raw) && (systemSuspended || startedAt < lastPowerTransitionAt)) {
          console.warn('Background sync interrupted around sleep/wake, retrying later:', raw);
          return;
        }
        console.error('Background sync failed:', e);
        if (!lifecycleDisposed && projectStore.dirPath === dirPath) {
          projectSync.projectDir = dirPath;
          projectSync.lastStatus = {
            last_sync: projectSync.lastSyncFor === dirPath ? projectSync.lastSyncAt : null,
            files_uploaded: 0,
            files_downloaded: 0,
            errors: [raw],
            in_progress: false,
            adoptable_project_id: null,
            conflicts: [],
          };
        }
        reportBackgroundSync(dirPath, raw);
      })
      .finally(() => {
        syncInFlight = null;
        if (projectStore.dirPath === dirPath) {
          if (clean || conflictsOnly) {
            fullSyncFailures = 0;
            editorRecoveryAttempted = false;
            nextFullScanAt = Date.now() + AUTO_SYNC_INTERVAL_MS;
          } else {
            fullSyncFailures++;
            nextFullScanAt = Date.now() + fullSyncRetryDelay(fullSyncFailures);
          }
        }
        const queued = syncQueuedFor;
        syncQueuedFor = null;
        if (queued) syncIfEnabled(queued);
      });
    return true;
  }

  type BackgroundSyncResult = {
    files_uploaded?: number;
    files_downloaded?: number;
    errors?: string[];
    conflicts?: string[];
    adoptable_project_id?: string | null;
    in_progress?: boolean;
    last_sync?: string | null;
  } | null;

  /** The first thing that kept a background sync from finishing, or null. */
  function backgroundSyncProblem(result: BackgroundSyncResult): string | null {
    if (!result) return null;
    if (result.conflicts?.length) return ctx.t('sync.action.conflicts', { count: result.conflicts.length });
    if (result.errors?.length) {
      // A locked encrypted folder is a state to resolve in settings, not a
      // transfer failure; never surface the raw backend wording for it.
      if (result.errors.some(isEncryptionLockedSyncError)) {
        return ctx.t('sync.action.encryptionLocked');
      }
      return result.errors.find((error) => !isTransientSyncError(error)) ?? result.errors[0];
    }
    if (result.adoptable_project_id) return ctx.t('sync.error.legacyMoved');
    return null;
  }

  /**
   * Background syncs run every second, so a failure is shown once (toast +
   * sync button state) and cleared by the next clean run, instead of being
   * swallowed. While a full sync keeps failing, per-file editor sync cannot
   * upload anything either, so silence here looked like "sync does nothing".
   */
  function reportBackgroundSync(dirPath: string, rawProblem: string | null) {
    if (lifecycleDisposed || projectStore.dirPath !== dirPath) return;
    // A dropped connection (sleep, network change, server keep-alive) is
    // retried 30 s later and almost always clears by itself; only one that
    // keeps failing across both run count and minimum wall time is worth
    // interrupting the writer for.
    if (rawProblem && isTransientSyncError(rawProblem)) {
      const now = Date.now();
      if (transientSyncFailures === 0 || now - lastTransientFailureAt > TRANSIENT_SYNC_STALE_GAP_MS) {
        transientSyncFailures = 1;
        firstTransientFailureAt = now;
      } else {
        transientSyncFailures++;
      }
      lastTransientFailureAt = now;
      if (
        transientSyncFailures < TRANSIENT_SYNC_FAILURES_BEFORE_NOTICE
        || now - firstTransientFailureAt < TRANSIENT_SYNC_MIN_DURATION_MS
      ) {
        console.warn('Background sync interrupted, retrying:', rawProblem);
        return;
      }
    } else {
      transientSyncFailures = 0;
      firstTransientFailureAt = 0;
      lastTransientFailureAt = 0;
    }
    if (!rawProblem) {
      if (projectSync.backgroundErrorFor === dirPath) {
        projectSync.backgroundErrorFor = null;
        projectSync.backgroundError = '';
      }
      clearOperationError(SYNC_ERROR_SOURCE);
      return;
    }
    const problem = formatSyncError(rawProblem, ctx.t, { autoRetry: true });
    const repeated = projectSync.backgroundErrorFor === dirPath && projectSync.backgroundError === problem;
    projectSync.backgroundErrorFor = dirPath;
    projectSync.backgroundError = problem;
    if (repeated) return;
    console.error('Background sync incomplete:', rawProblem);
    notifyOperationError(ctx.t('sync.action.failed', { error: problem }), SYNC_ERROR_SOURCE);
  }

  /**
   * Each pane's open document receives text updates independently of long
   * project discovery. The full scan still discovers every file.
   */
  function syncOpenDocuments(dirPath: string | null) {
    const open = (tabsStore.panes ?? []).map(p =>
      p.tabs.find(tab => tab.id === p.activeTabId)?.filePath);
    if (tabsStore.activeTab?.filePath) open.push(tabsStore.activeTab.filePath);
    syncEditorPaths(dirPath, open.filter((p): p is string => !!p));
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
    if (lifecycleDisposed || systemSuspended || onlineSettleTimer !== undefined || editorInFlight || editorRetryTimer !== undefined) return;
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
    let failedErrors: string[] | null = null;
    let transferred = false;
    let conflicts = new Set<string>();
    function retainFailedPaths(failed: string[]) {
      if (!failed.length || lifecycleDisposed || syncEnabledFor !== dirPath || projectStore.dirPath !== dirPath) return;
      const pending = editorQueue.get(dirPath) ?? new Set<string>();
      for (const path of failed) pending.add(path);
      editorQueue.set(dirPath, pending);
    }
    /** Logs a failure once per distinct message, not on every retry. */
    function noteFailure(errors: string[]) {
      failedErrors = errors;
      const message = errors.join('\n');
      if (message !== lastEditorError) console.error('Editor sync failed:', errors);
      lastEditorError = message;
    }
    editorInFlight = invoke<{
      files_uploaded?: number;
      files_downloaded: number;
      errors: string[];
      conflicts?: string[];
      last_sync?: string | null;
    } | null | undefined>(
      'sync_editor_files', { projectDir: dirPath, paths },
    ).then(result => {
      if (!lifecycleDisposed && (result?.files_downloaded ?? 0) > 0)
        window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
      conflicts = new Set(result?.conflicts ?? []);
      if (conflicts.size > 0 && !lifecycleDisposed && projectStore.dirPath === dirPath) {
        const previous: SyncStatus | null =
          projectSync.projectDir === dirPath ? projectSync.lastStatus : null;
        const mergedConflicts = [...new Set([...(previous?.conflicts ?? []), ...conflicts])];
        const mergedErrors = [...new Set([...(previous?.errors ?? []), ...(result?.errors ?? [])])];
        projectSync.projectDir = dirPath;
        projectSync.lastStatus = {
          last_sync: result?.last_sync ?? previous?.last_sync ?? null,
          files_uploaded: result?.files_uploaded ?? previous?.files_uploaded ?? 0,
          files_downloaded: result?.files_downloaded ?? previous?.files_downloaded ?? 0,
          errors: mergedErrors,
          in_progress: previous?.in_progress ?? false,
          adoptable_project_id: previous?.adoptable_project_id ?? null,
          conflicts: mergedConflicts,
        };
        const problem = ctx.t('sync.action.conflicts', { count: mergedConflicts.length });
        const repeated = projectSync.backgroundErrorFor === dirPath && projectSync.backgroundError === problem;
        projectSync.backgroundErrorFor = dirPath;
        projectSync.backgroundError = problem;
        if (!repeated) {
          notifyOperationError(ctx.t('sync.action.failed', { error: problem }), SYNC_ERROR_SOURCE);
        }
      }
      const nonConflictErrors = (result?.errors ?? []).filter(error => !isConflictError(error));
      // Conflicts wait for explicit review; only non-conflict errors trigger retries.
      if (nonConflictErrors.length > 0) {
        noteFailure(nonConflictErrors);
        // Per-path read failures are returned in SyncStatus, not rejected IPC.
        // Keep retrying saved paths while leaving conflicts to explicit review.
        retainFailedPaths(paths.filter(path => !conflicts.has(path)));
      }
      if (!failedErrors && conflicts.size === 0) {
        transferred = ((result?.files_uploaded ?? 0) + (result?.files_downloaded ?? 0)) > 0;
      }
    }).catch(e => {
      noteFailure([e instanceof Error ? e.message : String(e)]);
      // A failed save on a background tab must not disappear from the queue.
      retainFailedPaths(paths);
    }).finally(() => {
      editorInFlight = null;
      const recoveredFromFailure = !failedErrors && conflicts.size === 0 && editorFailures > 0;
      if (failedErrors) {
        editorFailures++;
      } else {
        editorFailures = 0;
        lastEditorError = '';
      }
      if (failedErrors && !lifecycleDisposed && !systemSuspended) {
        // Back off while failures persist. Until the timer fires the
        // per-second poll only queues paths; it sends no IPC.
        editorRetryTimer = window.setTimeout(() => {
          editorRetryTimer = undefined;
          drainEditorQueue();
        }, editorRetryDelay(editorFailures, failedErrors));
      } else if (!failedErrors) {
        drainEditorQueue();
        if (!lifecycleDisposed && projectStore.dirPath === dirPath) {
          if (recoveredFromFailure && (transientSyncFailures > 0 || fullSyncFailures > 0)) {
            syncIfEnabled(dirPath);
          } else if (
            transferred
            && !editorRecoveryAttempted
            && !(projectSync.lastStatus?.conflicts?.length)
            && !projectSync.lastStatus?.adoptable_project_id
            && (
              fullSyncFailures > 0
              || transientSyncFailures > 0
              || (projectSync.projectDir === dirPath && projectSync.outcome === 'error')
            )
          ) {
            if (syncIfEnabled(dirPath)) {
              editorRecoveryAttempted = true;
            }
          }
        }
      }
    });
  }

  /**
   * Upload saved files once saving has paused for `UPLOAD_DELAY_MS` (and at
   * least every `UPLOAD_MAX_WAIT_MS` while it continues). Auto-save writes
   * the disk every second of idle typing; sending each of those writes to the
   * server made one request per pause and kept slow providers saturated.
   * Whole-project discovery keeps its own cadence.
   */
  function handleFileSaved(event: Event) {
    const detail = (event as CustomEvent<{ filePath?: string; previousPath?: string }>).detail;
    const filePath = detail?.filePath;
    const dirPath = projectStore.dirPath;
    if (!filePath || !dirPath || !pathStartsWithChild(filePath, dirPath)) return;
    if (syncEnabledFor !== dirPath) return;
    const pending = pendingUploads.get(dirPath) ?? new Set<string>();
    if (!pendingUploads.size) firstPendingUploadAt = Date.now();
    pending.add(filePath);
    if (detail?.previousPath && detail.previousPath !== filePath && pathStartsWithChild(detail.previousPath, dirPath)) {
      pending.add(detail.previousPath);
    }
    pendingUploads.set(dirPath, pending);
    window.clearTimeout(uploadTimer);
    const deadline = firstPendingUploadAt + UPLOAD_MAX_WAIT_MS;
    uploadTimer = window.setTimeout(flushPendingUploads,
      Math.max(0, Math.min(UPLOAD_DELAY_MS, deadline - Date.now())));
  }

  /** Send every saved-but-not-uploaded file now (leaving, closing, timer). */
  function flushPendingUploads() {
    window.clearTimeout(uploadTimer);
    uploadTimer = undefined;
    const uploads = [...pendingUploads];
    pendingUploads.clear();
    for (const [dirPath, files] of uploads) syncEditorPaths(dirPath, [...files]);
  }

  /** Check the open documents now and restart their poll interval. */
  function pollOpenDocumentsNow(dirPath: string | null) {
    nextEditorPollAt = Date.now() + EDITOR_POLL_INTERVAL_MS;
    syncOpenDocuments(dirPath);
  }
  function handleViewSettingsSaved(event: Event) {
    const detail = (event as CustomEvent<{ dirPath?: string; isProjectScoped?: boolean }>).detail;
    const dirPath = projectStore.dirPath;
    if (!dirPath || detail?.dirPath !== dirPath || syncEnabledFor !== dirPath) return;
    const viewFile = detail.isProjectScoped
      ? `${dirPath}/.novelist/project.toml`
      : `${dirPath}/.novelist/view.json`;
    const pending = pendingUploads.get(dirPath) ?? new Set<string>();
    if (!pendingUploads.size) firstPendingUploadAt = Date.now();
    pending.add(viewFile);
    pendingUploads.set(dirPath, pending);
    window.clearTimeout(uploadTimer);
    const deadline = firstPendingUploadAt + UPLOAD_MAX_WAIT_MS;
    uploadTimer = window.setTimeout(flushPendingUploads,
      Math.max(0, Math.min(UPLOAD_DELAY_MS, deadline - Date.now())));
  }
  window.addEventListener('novelist-file-saved', handleFileSaved);
  window.addEventListener('novelist-view-settings-saved', handleViewSettingsSaved);


  /**
   * Mobile persistence: debounce an auto-save after edits (typing, dictation
   * and IME commits all emit `input` / composition-end), and flush on
   * background. There is no file watcher on mobile; external changes are
   * picked up by the resume rescan in app-events.
   */
  function wireMobileLifecycle(): () => void {
    let debounceTimer: number | undefined;
    let flushing: Promise<void> | null = null;

    /**
     * Mobile always autosaves. A desktop project does so only while it syncs
     * (an unsaved edit there would be overwritten by the other device's
     * version); otherwise desktop keeps explicit saves, and hiding or
     * minimizing the window must not write files or steal editor focus.
     */
    const autosaves = () =>
      platform.isMobile || (!!syncEnabledFor && syncEnabledFor === projectStore.dirPath);
    const armSave = (followUp: boolean) => {
      if (!autosaves()) return;
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        debounceTimer = undefined;
        void ctx.saveDirtyTabs().then(() => {
          // Keys typed while a slow write was running keep the tab dirty
          // without another `input`/dirty transition; save them once more.
          if (followUp && debounceTimer === undefined && tabsStore.dirtyTabs.length > 0) armSave(false);
        });
      }, MOBILE_AUTOSAVE_DEBOUNCE_MS);
    };
    const scheduleSave = () => armSave(true);

    // A tab turning dirty (editor, canvas/kanban, chapters) also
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
      const input = tab && tabsStore.composingInput(tab.id);
      if (!input) return;
      // Executor form (not Promise.withResolvers): iOS 16 WKWebView lacks it.
      const settled = new Promise<void>((resolve) => {
        const done = () => { window.removeEventListener('novelist-composition-end', done); resolve(); };
        window.addEventListener('novelist-composition-end', done);
        window.setTimeout(done, COMPOSITION_SETTLE_TIMEOUT_MS);
      });
      input.blur();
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
        } catch (e) {
          console.error('[lifecycle] background flush failed:', e);
        }
        // Saved files go out first (small, quick); the OS may suspend the
        // app before a whole-project sync finishes.
        if (!systemSuspended) {
          clearOnlineSettleTimer();
          clearEditorRetryTimer();
        }
        flushPendingUploads();
        if (editorQueue.size > 0) drainEditorQueue();
        syncIfEnabled(dirPath);
      })().finally(() => { flushing = null; });
      return flushing;
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        if (autosaves()) void flushForBackground();
      } else {
        if (systemSuspended) return;
        // Pull remote changes for synced projects; the resume rescan in
        // app-events reloads any open file the sync rewrote. The open
        // documents go first: the user is about to type into them.
        const dirPath = projectStore.dirPath;
        pollOpenDocumentsNow(dirPath);
        if (Date.now() - lastFullSyncAt >= FOREGROUND_RESYNC_MIN_MS) syncIfEnabled(dirPath);
        void syncLibraryProjects();
      }
    };
    // Returning to a desktop window that stayed visible behind others.
    const handleFocus = () => { pollOpenDocumentsNow(projectStore.dirPath); };
    // Leaving a desktop window: flush debounced saved uploads so another device sees them promptly.
    const handleWindowBlur = () => { if (!platform.isMobile && uploadTimer !== undefined) flushPendingUploads(); };
    // A remote change was merged into unsaved text: save the combination.
    const handleTabMerged = () => scheduleSave();
    const handlePageHide = () => { if (autosaves()) void flushForBackground(); };

    document.addEventListener('input', scheduleSave, true);
    window.addEventListener('novelist-composition-end', scheduleSave);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('novelist-tab-merged', handleTabMerged);

    return () => {
      clearTimeout(debounceTimer);
      disposeDirtyEffect();
      document.removeEventListener('input', scheduleSave, true);
      window.removeEventListener('novelist-composition-end', scheduleSave);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('novelist-tab-merged', handleTabMerged);
    };
  }

  /**
   * The mobile app starts on the project library, and a project only syncs
   * while it is open: a phone that was never opened into a project fetched
   * nothing, however long it ran. While the library is showing, keep the
   * most recently opened synced projects current (on launch, on return to
   * the app, and every five minutes), one at a time.
   */
  let libraryTimer: number | undefined;
  let librarySyncing = false;
  let nextLibrarySyncAt = 0;
  async function syncLibraryProjects(): Promise<void> {
    if (!platform.isMobile || lifecycleDisposed || systemSuspended || librarySyncing || onlineSettleTimer !== undefined) return;
    if (projectStore.dirPath || !navigator.onLine || document.visibilityState !== 'visible') return;
    if (Date.now() < nextLibrarySyncAt) return;
    librarySyncing = true;
    try {
      const recent = await invoke<{ path: string }[] | null>('get_recent_projects');
      for (const project of (recent ?? []).slice(0, LIBRARY_SYNC_LIMIT)) {
        // A project that was opened meanwhile is synced by its own timer.
        if (lifecycleDisposed || projectStore.dirPath) break;
        const config = await invoke<{ enabled?: boolean } | null>('get_sync_config', { projectDir: project.path });
        if (!config?.enabled) continue;
        const result = await invoke<BackgroundSyncResult>('sync_now', { projectDir: project.path });
        if (result?.errors?.length) console.warn('Library sync incomplete:', project.path, result.errors[0]);
        window.dispatchEvent(new CustomEvent('novelist-sync-completed'));
      }
    } catch (e) {
      console.warn('Library sync failed:', e);
    } finally {
      librarySyncing = false;
      nextLibrarySyncAt = Date.now() + AUTO_SYNC_INTERVAL_MS;
    }
  }
  if (platform.isMobile) {
    libraryTimer = window.setInterval(() => { void syncLibraryProjects(); }, 30_000);
  }
  const disposeLibraryEffect = $effect.root(() => {
    $effect(() => {
      if (!projectStore.dirPath) void syncLibraryProjects();
    });
  });

  // Final sync attempt on app close.
  function handleBeforeUnload() {
    clearOnlineSettleTimer();
    clearEditorRetryTimer();
    flushPendingUploads();
    if (editorQueue.size > 0) drainEditorQueue();
    if (projectStore.dirPath) {
      invoke('sync_now', { projectDir: projectStore.dirPath }).catch(() => {});
    }
  }
  window.addEventListener('beforeunload', handleBeforeUnload);

  return () => {
    lifecycleDisposed = true;
    unlistenCloseRequested?.();
    unlistenPowerState?.();
    window.removeEventListener('beforeunload', handleBeforeUnload);
    window.removeEventListener('novelist-file-saved', handleFileSaved);
    window.removeEventListener('novelist-view-settings-saved', handleViewSettingsSaved);
    window.removeEventListener('novelist-sync-config-changed', handleSyncConfigChanged);
    window.removeEventListener('novelist-webdav-connection-changed', handleWebdavConnectionChanged);
    window.removeEventListener('novelist-sync-completed', handleManualSyncCompleted);
    window.removeEventListener('online', handleOnline);
    window.removeEventListener('offline', handleOffline);
    clearOnlineSettleTimer();
    clearSyncTimer(false);
    disposeSyncEffect();
    disposeLibraryEffect();
    window.clearInterval(libraryTimer);
    editorQueue.clear();
    disposeMobile();
  };
}
