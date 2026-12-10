import type { Page } from '@playwright/test';
import { test, expect, openRecentProject } from './app-fixture';
import { MOCK_PROJECT_DIR } from './mock-data';

const FILE = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
const LOCAL = '# 本地写作\n\n取消和失败时都应保留这段文字。';
const EXTERNAL = '# 外部版本\n\n这段内容不能被自动覆盖。';
type Host = Window & {
  __novelistBack(): boolean;
  __test_api__: {
    getActiveEditor(): { filePath: string; view: { state: { doc: { toString(): string } } } } | null;
    setActiveEditorDocument(text: string, selection: { anchor: number; head: number }): Promise<void>;
  };
  __TAURI_INTERNALS__: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
  __CONFLICT_TEST__: { blockWrites: boolean; failNextRead: boolean };
};

export function externalConflictUiTests(touch: boolean) {
  async function open(app: Page) {
    if (touch) await app.getByTestId('library-project-0').tap();
    else await openRecentProject(app);
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await expect.poll(() => app.evaluate(() => (window as unknown as Host).__test_api__.getActiveEditor()?.filePath)).toBe(FILE);
    await expect(app.locator('.cm-content')).toBeVisible();
    await expect(app.locator('.cm-content')).toBeFocused();
  }
  const text = (app: Page) => app.evaluate(() => (window as unknown as Host).__test_api__.getActiveEditor()?.view.state.doc.toString());
  const back = (app: Page) => touch
    ? app.evaluate(() => (window as unknown as Host).__novelistBack())
    : app.keyboard.press('Escape');

  test.describe('external conflict and unsaved cancellation', () => {
    test.use({ allowedBrowserErrors: [/^console: \[autosave\] Chapter 1\.md: Error: Fixture disk is temporarily unavailable$/] });
    test('saving protects external bytes before a watcher notification arrives', async ({ app, mockState, appKeys }) => {
      await open(app);
      const metaKey = await app.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform));
      await app.evaluate(content => (window as unknown as Host).__test_api__.setActiveEditorDocument(content, { anchor: 0, head: 0 }), LOCAL);
      // A real disk change can precede notify/poll delivery. Do not emit the
      // event: the write itself must reject this stale editor baseline.
      await mockState.setFileContent(FILE, EXTERNAL);
      await appKeys.press('s', { metaKey, ctrlKey: !metaKey });
      const dialog = app.getByRole('dialog', { name: 'External Change Detected' });
      await expect(dialog).toBeVisible();
      expect((await mockState.getWrittenFiles())[FILE]).toBeUndefined();
      expect(await text(app)).toBe(LOCAL);
      await dialog.getByRole('button', { name: 'Load Theirs', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      expect(await text(app)).toBe(EXTERNAL);
      const revised = EXTERNAL + '\n\n选择完成后的新修订。';
      await app.evaluate(content => (window as unknown as Host).__test_api__.setActiveEditorDocument(content, { anchor: 0, head: 0 }), revised);
      await appKeys.press('s', { metaKey, ctrlKey: !metaKey });
      await expect.poll(async () => (await mockState.getWrittenFiles())[FILE]).toBe(revised);
      await expect(dialog).toHaveCount(0);
    });
    test('Back cancels a pending tab close and keeps its draft', async ({ app, mockState }, testInfo) => {
      await open(app);
      const filename = '很长的章节名称用于检查关闭确认和中文换行'.repeat(3) + '.md';
      const renamed = `${MOCK_PROJECT_DIR}/${filename}`;
      await mockState.renameFile(FILE, renamed);
      await mockState.emitEvent('file-renamed', { old_path: FILE, new_path: renamed });
      await expect(app.getByTestId(`tab-${filename}`)).toBeVisible();
      await app.evaluate(content => (window as unknown as Host).__test_api__.setActiveEditorDocument(content, { anchor: 0, head: 0 }), LOCAL);
      await app.getByTestId(`tab-close-${filename}`).click();
      const dialog = app.getByTestId('unsaved-changes-dialog');
      await expect(dialog).toBeVisible();
      await app.evaluate(() => document.documentElement.style.setProperty('--novelist-vv-height', '300px'));
      for (const id of ['unsaved-cancel', 'unsaved-dont-save', 'unsaved-save']) {
        const box = await app.getByTestId(id).boundingBox();
        expect(box!.y).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height).toBeLessThanOrEqual(touch ? 300.1 : app.viewportSize()!.height);
      }
      const message = dialog.getByRole('region');
      await message.focus();
      await expect(message).toBeFocused();
      // Arrow keys must not put the caret back into the editor behind the dialog.
      await app.keyboard.press('ArrowDown');
      await expect(message).toBeFocused();
      const overflows = await message.evaluate(el => el.scrollHeight > el.clientHeight);
      if (overflows) {
        // A key pressed before the resized layout is committed scrolls nothing.
        await expect.poll(async () => {
          await app.keyboard.press('ArrowDown');
          return message.evaluate(el => el.scrollTop);
        }).toBeGreaterThan(0);
      }
      await app.screenshot({ path: testInfo.outputPath('unsaved-long-name.png') });
      const handled = await back(app);
      if (touch) expect(handled).toBe(true);
      await expect(app.getByTestId('unsaved-changes-dialog')).toHaveCount(0);
      await expect(app.getByTestId(`tab-${filename}`)).toBeVisible();
      expect(await text(app)).toBe(LOCAL);
    });

    test('failed external reads keep the conflict guarded and allow retry', async ({ app, mockState }, testInfo) => {
      await open(app);
      await app.evaluate(({ path, touch }) => {
        const host = window as unknown as Host;
        const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
        // Hold mobile autosave only while arranging a genuinely dirty buffer
        // and a different disk version; release it once the conflict is visible.
        host.__CONFLICT_TEST__ = { blockWrites: touch, failNextRead: false };
        host.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (args?.path === path) {
            if ((command === 'write_file' || command === 'write_file_if_unchanged') && host.__CONFLICT_TEST__.blockWrites) return Promise.reject(new Error('Fixture disk is temporarily unavailable'));
            if (command === 'read_file' && host.__CONFLICT_TEST__.failNextRead) {
              host.__CONFLICT_TEST__.failNextRead = false;
              return Promise.reject(new Error('Temporary read failure'));
            }
          }
          return original(command, args);
        };
      }, { path: FILE, touch });
      await app.evaluate(content => (window as unknown as Host).__test_api__.setActiveEditorDocument(content, { anchor: 0, head: 0 }), LOCAL);
      await mockState.setFileContent(FILE, EXTERNAL);
      await mockState.emitEvent('file-changed', { path: FILE });
      const dialog = app.getByRole('dialog', { name: 'External Change Detected' });
      await expect(dialog).toBeVisible();
      await app.evaluate(() => {
        const host = window as unknown as Host;
        host.__CONFLICT_TEST__.blockWrites = false;
        host.__CONFLICT_TEST__.failNextRead = true;
      });
      await dialog.getByRole('button', { name: 'Load Theirs', exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('alert')).toContainText('Temporary read failure');
      await app.screenshot({ path: testInfo.outputPath('external-read-error.png') });
      const handled = await back(app);
      if (touch) expect(handled).toBe(true);
      await expect(dialog).toHaveCount(0);
      await expect(app.getByTestId('external-conflict-notice')).toBeVisible();
      await app.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await expect.poll(() => text(app)).toBe(LOCAL);
      expect((await mockState.getWrittenFiles())[FILE]).toBeUndefined();
      const toast = app.getByTestId('operation-error');
      if (await toast.isVisible()) await toast.getByRole('button').click();
      await app.screenshot({ path: testInfo.outputPath('external-choice-deferred.png') });
      await app.getByTestId('external-conflict-review').click();
      await expect(dialog).toBeVisible();
      await back(app);
      await expect(dialog).toHaveCount(0);
      await app.getByTestId(touch ? 'mobile-sync' : 'project-sync').click();
      await expect(dialog).toBeVisible();
      await expect(toast).toHaveCount(0);
      expect((await mockState.getWrittenFiles())[FILE]).toBeUndefined();
      await dialog.getByRole('button', { name: 'Load Theirs', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(app.getByTestId('external-conflict-notice')).toHaveCount(0);
      expect(await text(app)).toBe(EXTERNAL);
    });
  });
}
