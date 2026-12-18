import { test, expect, openRecentProject } from './app-fixture';
import { MOCK_PROJECT_DIR } from './mock-data';
import type { Page } from '@playwright/test';
import type { SyncStatus } from '../../../app/lib/ipc/commands';

const CHAPTER = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
const CONTENT = '# Chapter 1\n\n手动同步前保存这段新内容。';
const SUCCESS: SyncStatus = {
  last_sync: '2026-11-05T12:00:00Z', files_uploaded: 1, files_downloaded: 0,
  errors: [], conflicts: [], in_progress: false, adoptable_project_id: null,
};

type SyncWindow = Window & {
  __TAURI_INTERNALS__: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
  __TAURI_MOCK_STATE__: { setSyncConfig(project: string, value: Record<string, unknown>): void; writtenFiles: Record<string, string> };
  __test_api__: {
    getActiveEditor(): { filePath: string } | null;
    setActiveEditorDocument(content: string, selection: { anchor: number; head: number }): Promise<void>;
    toggleSettings(): void;
  };
  __MANUAL_SYNC_TEST__: { calls: number; saved: string | undefined; release(result: SyncStatus): void };
};

async function installSync(app: Page) {
  await app.evaluate(({ project, chapter }) => {
    const host = window as unknown as SyncWindow;
    host.__TAURI_MOCK_STATE__.setSyncConfig(project, {
      enabled: true, webdav_url: 'https://dav.example.com', remote_directory: 'Novelist',
      username: 'writer', password: '', interval_minutes: 0,
      legacy_remote_acknowledged: true, cloud_account: false,
    });
    const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
    host.__MANUAL_SYNC_TEST__ = { calls: 0, saved: undefined, release: () => {} };
    host.__TAURI_INTERNALS__.invoke = (command, args) => {
      if (command === 'sync_now') {
        const state = host.__MANUAL_SYNC_TEST__;
        state.calls++;
        state.saved = host.__TAURI_MOCK_STATE__.writtenFiles[chapter];
        // Release settles every pending call: once online, the scheduled
        // background scan may call sync_now alongside the manual action.
        const previous = state.release;
        return new Promise<SyncStatus>(resolve => {
          state.release = (result) => { previous(result); resolve(result); };
        });
      }
      return original(command, args);
    };
  }, { project: MOCK_PROJECT_DIR, chapter: CHAPTER });
}

export function projectSyncButtonTests(touch: boolean) {
  const id = touch ? 'mobile-sync' : 'project-sync';
  async function open(app: Page) {
    if (touch) await app.getByTestId('library-project-0').click();
    else await openRecentProject(app);
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__test_api__.getActiveEditor()?.filePath)).toBe(CHAPTER);
    await expect(app.getByTestId(id)).toBeVisible();
  }

  /**
   * Opening a synced project starts a full background scan on the first
   * one-second tick. Let it run and settle it cleanly (the next scan is then
   * minutes away), so the counts below are the manual action's own and do
   * not depend on how quickly a loaded runner reaches the click.
   */
  async function openSynced(app: Page) {
    await open(app);
    await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
    await app.evaluate((result) => {
      const state = (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__;
      state.release(result);
      state.release = () => {};
      state.calls = 0;
      state.saved = undefined;
    }, { ...SUCCESS, last_sync: null, files_uploaded: 0 });
  }

  test.describe('manual project sync', () => {
    test('saves before syncing, blocks duplicate submissions and reports completion', async ({ app, mockState }, testInfo) => {
      await installSync(app);
      await openSynced(app);
      await app.evaluate(content => (window as unknown as SyncWindow).__test_api__
        .setActiveEditorDocument(content, { anchor: 0, head: 0 }), CONTENT);
      const button = app.getByTestId(id);
      await button.click();
      await expect(button).toHaveAttribute('aria-busy', 'true');
      await expect(button).toBeDisabled();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      expect(await app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.saved)).toBe(CONTENT);
      expect((await mockState.getWrittenFiles())[CHAPTER]).toBe(CONTENT);
      await app.screenshot({ path: testInfo.outputPath('sync-busy.png') });
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), SUCCESS);
      await expect(button).toHaveAttribute('aria-busy', 'false');
      await expect(button).toBeEnabled();
      // A brief check confirms the sync, then the button rests on its sync
      // icon again; the tooltip keeps the last sync time.
      await expect(button).toHaveAttribute('title', /^Sync complete · Last synced \S/);
      await expect(button).toHaveClass(/flashing/);
      await app.screenshot({ path: testInfo.outputPath('sync-complete.png') });
      await expect(button).not.toHaveClass(/flashing/, { timeout: 6_000 });
      await expect(button).toHaveAttribute('title', /^Sync Now · Last synced \S/);
      if (touch) await expect(app.getByTestId('mobile-save')).toHaveCount(0);
      else {
        const syncBox = await button.boundingBox();
        const shareBox = await app.locator('[data-testid^="share-menu-"]').boundingBox();
        expect(syncBox!.x + syncBox!.width).toBeLessThanOrEqual(shareBox!.x);
      }
      await app.screenshot({ path: testInfo.outputPath('sync-rest.png') });
    });

    test('opens sync settings without uploading an unconfigured project', async ({ app, mockState }) => {
      await open(app);
      await app.getByTestId(id).click();
      await expect(app.getByTestId('settings-overlay')).toBeVisible();
      expect((await mockState.getInvokeCalls()).filter(call => call.command === 'sync_now')).toHaveLength(0);
    });

    test('shows "not synced yet" on hover before a project has ever synced', async ({ app }) => {
      await installSync(app);
      await open(app);
      await expect(app.getByTestId(id)).toHaveAttribute('title', 'Sync Now · Not synced yet');
      await expect(app.getByTestId(id)).not.toHaveClass(/flashing/);
    });

    test('keeps local edits when offline and allows retry', async ({ app }) => {
      await installSync(app);
      await openSynced(app);
      await app.evaluate(content => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
        return (window as unknown as SyncWindow).__test_api__.setActiveEditorDocument(content, { anchor: 0, head: 0 });
      }, CONTENT);
      await app.getByTestId(id).click();
      await expect(app.getByTestId('operation-error')).toContainText('Changes are saved on this device');
      expect(await app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(0);
      expect(await app.evaluate(chapter => (window as unknown as SyncWindow).__TAURI_MOCK_STATE__.writtenFiles[chapter], CHAPTER)).toBe(CONTENT);
      await expect(app.getByTestId(id)).toBeEnabled();
      const before = await app.evaluate(() => {
        Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
        return (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls;
      });
      await app.getByTestId(id).click();
      // A scheduled background scan may also run now that the device is online;
      // the manual retry must add its own call either way.
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBeGreaterThan(before);
      await expect(app.getByTestId(id)).toHaveAttribute('aria-busy', 'true');
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), SUCCESS);
      await expect(app.getByTestId(id)).toHaveAttribute('title', /^Sync complete/);
      await expect(app.getByTestId('operation-error')).toHaveCount(0);
    });

    test('formats raw DNS sync errors, dismisses the sync toast on recovery, and preserves unrelated toasts', async ({ app }) => {
      await installSync(app);
      await openSynced(app);
      const toast = app.getByTestId('operation-error');
      const button = app.getByTestId(id);

      await button.click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await app.evaluate((result) => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), {
        ...SUCCESS,
        last_sync: null,
        files_uploaded: 0,
        errors: ['Project identity: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known'],
      });
      await expect(toast).toBeVisible();
      await expect(toast).toContainText('Could not reach the sync server');
      await expect(toast).not.toContainText('WebDAV GET failed');
      await expect(toast).not.toContainText('nodename nor servname');

      await button.click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(2);
      await app.evaluate((result) => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), SUCCESS);
      await expect(toast).toHaveCount(0);

      await app.evaluate(() => {
        window.dispatchEvent(new CustomEvent('novelist-operation-error', {
          detail: { message: 'Unrelated save warning' },
        }));
      });
      await expect(toast).toContainText('Unrelated save warning');

      await button.click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(3);
      await app.evaluate((result) => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), SUCCESS);
      await expect(toast).toContainText('Unrelated save warning');

      await button.click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(4);
      await app.evaluate((result) => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), {
        ...SUCCESS,
        last_sync: null,
        files_uploaded: 0,
        errors: [
          'Sync Chapter 1.md: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known',
          'Sync Chapter 2.md: WebDAV GET failed: error sending request: client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known',
        ],
      });
      await expect(toast).toBeVisible();
      await expect(toast).toContainText('Could not reach the sync server');
      await expect(toast).not.toContainText('WebDAV GET failed');
      await expect(toast).not.toContainText('nodename nor servname');

      if (touch) await app.getByTestId('mobile-settings').click();
      else await app.evaluate(() => (window as unknown as SyncWindow).__test_api__.toggleSettings());
      await expect(app.getByTestId('settings-dialog')).toBeVisible();
      await app.getByTestId('settings-section-sync').click();
      await app.getByTestId('settings-sync-pane-project').click();
      await expect(app.locator('#sync-panel-project')).toBeVisible();

      const syncErrors = app.getByTestId('sync-errors');
      await expect(syncErrors).toBeVisible();
      await expect(syncErrors).toHaveAttribute('role', 'alert');
      await expect(syncErrors.locator('> div')).toHaveCount(1);
      await expect(syncErrors).toContainText('Could not reach the sync server');
      await expect(syncErrors).not.toContainText('WebDAV GET failed');
      await expect(syncErrors).not.toContainText('nodename nor servname');

      await expect(toast).toBeVisible();
      await expect(app.locator('#sync-enabled')).toHaveAttribute('aria-checked', 'true');
      await app.locator('#sync-enabled').click();
      await expect(app.locator('#sync-enabled')).toHaveAttribute('aria-checked', 'false');
      await expect(toast).toHaveCount(0);
      await expect(syncErrors).toHaveCount(0);
    });

    test('shows conflicts instead of success and opens resolution settings', async ({ app }) => {
      await installSync(app);
      await openSynced(app);
      await app.getByTestId(id).click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), {
        ...SUCCESS, conflicts: ['Chapter 1.md'], errors: ['Sync Chapter 1.md: conflict'],
      });
      await expect(app.getByTestId('settings-overlay')).toBeVisible();
      await expect(app.getByTestId('settings-sync-pane-project')).toHaveAttribute('aria-selected', 'true');
      await expect(app.locator('#sync-panel-project')).toContainText('Chapter 1.md');
      await expect(app.getByTestId('sync-conflict').getByRole('button', { name: 'Keep both', exact: true })).toBeVisible();
      await expect(app.getByTestId('operation-error')).toHaveCount(0);
      expect(await app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await expect(app.getByTestId(id)).toHaveAttribute('title', 'Sync incomplete. Click to retry');
    });

    test('shows cloud conflict choices immediately without repeating the full sync', async ({ app }) => {
      await installSync(app);
      await app.evaluate(project => {
        const host = window as unknown as SyncWindow;
        host.__TAURI_MOCK_STATE__.setSyncConfig(project, {
          enabled: true, webdav_url: 'https://dav.example.com', remote_directory: 'Novelist',
          username: 'writer', password: '', interval_minutes: 0,
          legacy_remote_acknowledged: true, cloud_account: true,
        });
        const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
        const account = { connected: true, endpoint: 'https://dav.example.com', remote_directory: 'Novelist',
          host: 'dav.example.com', username: 'writer', connected_at: null, credential_storage: 'system_keychain' };
        host.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command === 'get_cloud_account') return Promise.resolve(account);
          if (command === 'check_cloud_account') return Promise.resolve({ account, state: 'online', message: null });
          if (command === 'get_cloud_project_binding') return Promise.resolve({ linked: true, enabled: true,
            other_account: false, custom_webdav: false, interval_minutes: 0, last_sync: null });
          return original(command, args);
        };
      }, MOCK_PROJECT_DIR);
      await openSynced(app);
      await app.getByTestId(id).click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), {
        ...SUCCESS, conflicts: ['Chapter 1.md'], errors: ['Sync Chapter 1.md: conflict'],
      });
      await expect(app.getByTestId('settings-sync-pane-cloud')).toHaveAttribute('aria-selected', 'true');
      await expect(app.getByTestId('cloud-conflict')).toContainText('Chapter 1.md');
      await expect(app.getByTestId('cloud-conflict').getByRole('button', { name: 'Keep both' })).toBeVisible();
      expect(await app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
    });

    test('manual WebDAV conflicts can retry a failed choice and keep both versions', async ({ app, mockState }, testInfo) => {
      await installSync(app);
      await app.evaluate(() => {
        const host = window as unknown as SyncWindow;
        const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
        let attempts = 0;
        host.__TAURI_INTERNALS__.invoke = async (command, args) => {
          if (command === 'resolve_sync_conflict') {
            if (++attempts === 1) throw new Error('Remote changed again');
            await original(command, args);
            return 'Chapter 1.remote-copy.md';
          }
          return original(command, args);
        };
      });
      await openSynced(app);
      await app.getByTestId(id).click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), {
        ...SUCCESS, conflicts: ['Chapter 1.md'], errors: ['Sync Chapter 1.md: conflict'],
      });
      const choices = app.getByTestId('sync-conflict');
      await expect(choices).toContainText('Chapter 1.md');
      await choices.getByRole('button', { name: 'Keep both', exact: true }).click();
      await expect(app.getByRole('alert').filter({ hasText: 'Remote changed again' })).toBeVisible();
      await expect(choices.getByRole('button', { name: 'Keep both', exact: true })).toBeEnabled();
      expect(await app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(1);
      await app.screenshot({ path: testInfo.outputPath('manual-conflict-retry.png') });
      await choices.getByRole('button', { name: 'Keep both', exact: true }).click();
      await expect.poll(() => app.evaluate(() => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.calls)).toBe(2);
      expect((await mockState.getInvokeCalls()).filter(call => call.command === 'resolve_sync_conflict').at(-1)?.args)
        .toEqual({ projectDir: MOCK_PROJECT_DIR, path: 'Chapter 1.md', resolution: 'keep_both' });
      await app.evaluate(result => (window as unknown as SyncWindow).__MANUAL_SYNC_TEST__.release(result), SUCCESS);
      await expect(choices).toHaveCount(0);
      await expect(app.getByRole('status').filter({ hasText: 'Chapter 1.remote-copy.md' })).toBeVisible();
    });
  });
}
