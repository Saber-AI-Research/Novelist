import type { SyncStatus } from '$lib/ipc/commands';

/** How long the sync button shows its check mark after a completed sync. */
export const SYNC_SUCCESS_FLASH_MS = 3_000;

/** Manual project sync state shared by the touch toolbar and desktop panes. */
export const projectSync = $state({
  projectDir: null as string | null,
  busy: false,
  outcome: 'idle' as 'idle' | 'success' | 'error',
  lastStatus: null as SyncStatus | null,
  /** Project whose automatic (background) sync last failed, if any. */
  backgroundErrorFor: null as string | null,
  /** First problem reported by that failed background sync. */
  backgroundError: '',
  /** Project that `lastSyncAt` describes. */
  lastSyncFor: null as string | null,
  /** ISO time of that project's last completed sync, from the backend. */
  lastSyncAt: null as string | null,
  /** Project whose sync just completed; the button shows a check briefly. */
  flashFor: null as string | null,
});

let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Remember when `dir` last synced, without announcing a new sync. */
export function setLastSync(dir: string, iso: string | null): void {
  projectSync.lastSyncFor = dir;
  projectSync.lastSyncAt = iso;
}

/** A sync of `dir` completed cleanly: record its time and flash the check. */
export function markSynced(dir: string, iso: string | null): void {
  if (iso) setLastSync(dir, iso);
  projectSync.flashFor = dir;
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    if (projectSync.flashFor === dir) projectSync.flashFor = null;
  }, SYNC_SUCCESS_FLASH_MS);
}
