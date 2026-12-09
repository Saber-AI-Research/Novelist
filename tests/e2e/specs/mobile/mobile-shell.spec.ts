import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../../fixtures/mock-data';

// Playwright's Node runner provides Buffer; the app tsconfig deliberately has
// no Node types (same scoped declaration as publish-cover.spec.ts).
declare const Buffer: {
  from(bytes: Uint8Array): unknown;
};

/**
 * Valid STORED project archive (346 bytes, fixed timestamps) with
 * `.novelist/project.toml` (`name = "旧稿"`) and a CJK chapter
 * `第一章.md` = "# 第一章\n\n雨夜里，旧稿重新开始。\n". Generated once with
 * Python's zipfile; the native importer itself is covered by Rust tests.
 */
const PROJECT_ZIP_BASE64 =
  'UEsDBBQAAAAAAABgXF1i5VtTOQAAADkAAAAWAAAALm5vdmVsaXN0L3Byb2plY3QudG9tbFtwcm9qZWN0XQpuYW1lID0gIuaXp+eovyIKdHlwZSA9ICJub3ZlbCIKdmVyc2lvbiA9ICIxLjAiClBLAwQUAAAIAAAAYFxd0uzuri8AAAAvAAAADAAAAOesrOS4gOeroC5tZCMg56ys5LiA56ugCgrpm6jlpJzph4zvvIzml6fnqL/ph43mlrDlvIDlp4vjgIIKUEsBAhQDFAAAAAAAAGBcXWLlW1M5AAAAOQAAABYAAAAAAAAAAAAAAIABAAAAAC5ub3ZlbGlzdC9wcm9qZWN0LnRvbWxQSwECFAMUAAAIAAAAYFxd0uzuri8AAAAvAAAADAAAAAAAAAAAAAAAgAFtAAAA56ys5LiA56ugLm1kUEsFBgAAAAACAAIAfgAAAMYAAAAAAA==';

/**
 * Mobile touch shell (runs in the iphone / ipad / ipad-landscape /
 * android-phone Playwright projects with `mockPlatform` ios/android).
 * Browser mocks prove the frontend state machine and IPC requests only;
 * on-screen keyboards, IME/dictation, native share sheets and OS
 * backgrounding still need the real-device checklist.
 */

const CHAPTER_1 = `${MOCK_PROJECT_DIR}/Chapter 1.md`;

/** Test seams installed by App.svelte and the Tauri mock. */
type ShellTestWindow = Window & {
  __test_api__: {
    openFile(path: string): Promise<void>;
    getActiveEditor(): { filePath: string; view: { state: { doc: { toString(): string } } } } | null;
    setActiveEditorDocument(content: string, selection: { anchor: number; head: number }): Promise<void>;
  };
  __TAURI_MOCK_STATE__: { sharedFiles: Array<{ path: string; mimeType: string }> };
  /** Android system Back seam (App.svelte). */
  __novelistBack(): boolean;
};

/** Viewports below 1024px wide use the sidebar drawer and overlay panels. */
function isCompact(app: Page): boolean {
  return (app.viewportSize()?.width ?? 0) < 1024;
}

function activeFilePath(app: Page): Promise<string | null> {
  return app.evaluate(() => (window as unknown as ShellTestWindow).__test_api__.getActiveEditor()?.filePath ?? null);
}

function activeDocument(app: Page): Promise<string | null> {
  return app.evaluate(() => (window as unknown as ShellTestWindow).__test_api__.getActiveEditor()?.view.state.doc.toString() ?? null);
}

function setActiveDocument(app: Page, content: string, anchor: number, head: number): Promise<void> {
  return app.evaluate(
    ({ content, anchor, head }) => (window as unknown as ShellTestWindow).__test_api__
      .setActiveEditorDocument(content, { anchor, head }),
    { content, anchor, head },
  );
}

async function openLibraryProject(app: Page) {
  await app.getByTestId('library-project-0').tap();
  await expect(app.getByTestId('app-layout')).toBeVisible();
  await expect(app.getByTestId('mobile-toolbar')).toBeVisible();
}

async function openChapter(app: Page, fileName = 'Chapter 1.md', projectDir = MOCK_PROJECT_DIR) {
  // With no restored file the drawer opens by itself on compact layouts;
  // wide iPads dock the sidebar.
  await app.getByTestId(`sidebar-file-${fileName}`).tap();
  await expect.poll(() => activeFilePath(app)).toBe(`${projectDir}/${fileName}`);
}

async function blurEditor(app: Page) {
  await app.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
}

async function setVisibility(app: Page, state: 'hidden' | 'visible') {
  await app.evaluate((next) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => next });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test.describe('mobile shell', () => {
  test('boots with native mobile capabilities and a library-first welcome', async ({ app, mockPlatform }) => {
    await expect(app.locator('html')).toHaveAttribute('data-mobile', 'true');
    await expect(app.locator('html')).toHaveAttribute('data-os', mockPlatform);
    await expect(app.getByTestId('platform-init-error')).toHaveCount(0);
    await expect(app.getByTestId('welcome-library-list')).toBeVisible();
    await expect(app.getByTestId('library-project-0')).toContainText('Test Novel');
    // Desktop-only entry points (arbitrary folders, desktop file paths,
    // scratch files that need a Save As dialog) are absent.
    await expect(app.getByTestId('welcome-open-folder')).toHaveCount(0);
    await expect(app.getByTestId('welcome-open-file')).toHaveCount(0);
    await expect(app.getByTestId('welcome-new-file')).toHaveCount(0);
    await expect(app.getByTestId('welcome-import-project')).toBeVisible();
  });

  test('opens a chapter from the drawer and formats it without losing the caret', async ({ app }) => {
    await openLibraryProject(app);
    await openChapter(app);
    if (isCompact(app)) await expect(app.getByTestId('sidebar-drawer-scrim')).toHaveCount(0);

    await setActiveDocument(app, '你好 world', 0, 2);
    await expect(app.getByTestId('format-toolbar')).toBeVisible();

    await app.getByTestId('format-editor-bold').tap();
    await expect.poll(() => activeDocument(app)).toBe('**你好** world');
    expect(await app.evaluate(() => !!document.activeElement?.closest('.cm-editor'))).toBe(true);

    await app.getByTestId('format-editor-cjk-quotes').tap();
    await expect.poll(() => activeDocument(app)).toContain('「');

    await app.getByTestId('format-editor-undo').tap();
    await app.getByTestId('format-editor-undo').tap();
    await expect.poll(() => activeDocument(app)).toBe('你好 world');
  });

  test('long chapter names keep the status row above the phone panel bar', async ({ app }, testInfo) => {
    await openLibraryProject(app);
    await openChapter(app);
    const filename = '同步检查-很长的章节名称用于验证手机底部状态栏不会换行重叠.md';
    await app.evaluate(async ({ dir, filename }) => {
      const host = window as unknown as ShellTestWindow & {
        __TAURI_INTERNALS__: { invoke(command: string, args: Record<string, unknown>): Promise<unknown> };
      };
      const path = await host.__TAURI_INTERNALS__.invoke('create_file', { parentDir: dir, filename }) as string;
      await host.__test_api__.openFile(path);
    }, { dir: MOCK_PROJECT_DIR, filename });
    await setActiveDocument(app, '# 同步检查\n\n仅供界面回归检查。', 0, 0);
    // Opening/replacing the editor restores focus on its next animation frame.
    // Use the rendered control after that mount instead of racing it with a
    // programmatic blur before first paint.
    await app.getByTestId('format-hide-keyboard').tap();
    await expect(app.getByTestId('mobile-panel-bar')).toBeVisible();
    for (const width of [360, 390, 430]) {
      await app.setViewportSize({ width, height: 844 });
      const status = app.getByTestId('status-bar');
      await expect(status).toBeVisible();
      await expect(app.getByTestId('status-file-name')).toHaveText(filename);
      await expect.poll(async () => status.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await expect.poll(() => app.evaluate(() => {
        const row = document.querySelector('[data-testid="status-bar"]')?.getBoundingClientRect();
        const bar = document.querySelector('[data-testid="mobile-panel-bar"]')?.getBoundingClientRect();
        const words = document.querySelector('[data-testid="status-word-count"]')?.getBoundingClientRect();
        if (!row || !bar || !words) return false;
        return bar.y >= row.y + row.height - 1 && words.y + words.height <= row.y + row.height + 1;
      })).toBe(true);
      await app.screenshot({ path: testInfo.outputPath(`footer-${width}.png`) });
    }
  });

  test('writing and sharing controls retain platform touch areas on narrow screens', async ({ app, mockPlatform }, testInfo) => {
    await openLibraryProject(app);
    await openChapter(app);
    await blurEditor(app);
    const minimum = mockPlatform === 'android' ? 48 : 44;
    for (const width of [320, 354, 430]) {
      await app.setViewportSize({ width, height: 844 });
      for (const id of ['mobile-files-button', 'mobile-new-file', 'mobile-sync', 'mobile-palette', 'mobile-settings', 'share-menu-pane-1', 'tab-close-Chapter 1.md', 'toggle-outline']) {
        const control = app.getByTestId(id);
        await expect(control).toBeVisible();
        const box = await control.boundingBox();
        expect(box!.width, id).toBeGreaterThanOrEqual(minimum - 0.1);
        expect(box!.height, id).toBeGreaterThanOrEqual(minimum - 0.1);
        expect(box!.x, id).toBeGreaterThanOrEqual(-0.1);
        expect(box!.x + box!.width, id).toBeLessThanOrEqual(width + 0.1);
      }
      await app.getByTestId('share-menu-pane-1').tap();
      await expect(app.getByTestId('share-menu-pane-1')).toHaveAttribute('aria-expanded', 'true');
      for (const item of await app.getByRole('menuitem').all()) {
        expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(minimum - 0.1);
      }
      await app.getByTestId('share-menu-pane-1').tap();
    }
    await app.screenshot({ path: testInfo.outputPath('touch-controls.png') });
  });

  test('phone sync settings show one panel at a time and fold advanced options', async ({ app }, testInfo) => {
    await openLibraryProject(app);
    await app.getByTestId('mobile-settings').tap();
    await expect(app.getByTestId('settings-overlay')).toBeVisible();
    test.skip(!(await app.getByTestId('settings-phone-header').isVisible()), 'phone layout only');
    await app.getByTestId('settings-section-sync').tap();

    const panes = app.getByTestId('settings-sync-panes');
    await expect(panes).toBeVisible();
    await expect(app.getByTestId('settings-sync-pane-cloud')).toHaveAttribute('aria-selected', 'true');
    await expect(app.getByTestId('cloud-account-panel')).toBeVisible();
    await expect(app.getByTestId('account-panel')).toHaveCount(0);
    await expect(app.getByTestId('cloud-remote-directory')).toBeHidden();
    await app.screenshot({ path: testInfo.outputPath('sync-cloud.png') });

    await app.getByTestId('settings-sync-pane-account').tap();
    await expect(app.getByTestId('account-panel')).toBeVisible();
    await expect(app.getByTestId('cloud-account-panel')).toHaveCount(0);
    await app.screenshot({ path: testInfo.outputPath('sync-account.png') });

    await app.getByTestId('settings-sync-pane-project').tap();
    await expect(app.getByTestId('sync-webdav-url')).toBeVisible();
    await expect(app.getByTestId('sync-remote-directory')).toBeHidden();
    await app.screenshot({ path: testInfo.outputPath('sync-project.png') });
    await app.getByTestId('sync-advanced').locator('summary').tap();
    await expect(app.getByTestId('sync-remote-directory')).toBeVisible();
  });

  test('AI Talk opens as a sheet (or docked panel on wide iPads) with an accessible close', async ({ app }) => {
    await openLibraryProject(app);
    await openChapter(app);
    await blurEditor(app);

    await app.getByTestId('panel-toggle-ai-talk').tap();
    await expect(app.getByTestId('ai-talk-panel')).toBeVisible();
    if (isCompact(app)) {
      const sheet = app.getByTestId('panel-sheet');
      await expect(sheet).toBeVisible();
      await sheet.getByTestId('panel-sheet-close').tap();
      await expect(sheet).toHaveCount(0);
    } else {
      await expect(app.getByTestId('panel-sheet')).toHaveCount(0);
      await app.getByTestId('panel-toggle-ai-talk').tap();
    }
    await expect(app.getByTestId('ai-talk-panel')).toHaveCount(0);
  });

  test('a panel chip tapped with the file drawer open dismisses the drawer', async ({ app }) => {
    test.skip(!isCompact(app), 'wide iPads dock the sidebar; there is no drawer');
    await openLibraryProject(app);
    await openChapter(app);
    await blurEditor(app);

    await app.getByTestId('mobile-files-button').tap();
    await expect(app.getByTestId('sidebar-drawer-scrim')).toBeVisible();
    await app.getByTestId('toggle-snapshot').tap();
    await expect(app.getByTestId('sidebar-drawer-scrim')).toHaveCount(0);
    await expect(app.getByTestId('panel-sheet')).toBeVisible();
  });

  test('a bundled template inserted from the panel lands in the open chapter without the caret anchor', async ({ app }) => {
    await openLibraryProject(app);
    await openChapter(app);
    await setActiveDocument(app, '# 第一章\n\n', 7, 7);
    await blurEditor(app);

    await app.getByTestId('toggle-template').tap();
    await expect(app.getByTestId('template-panel')).toBeVisible();
    await app.getByTestId('template-row-bundled-chapter-skeleton').tap();

    await expect.poll(() => activeFilePath(app)).toBe(CHAPTER_1);
    await expect.poll(() => activeDocument(app)).toMatch(/^# 第一章\n\n[\s\S]*场景[\s\S]*冲突[\s\S]*转折/);
    expect(await activeDocument(app)).not.toContain('$|$');
  });

  test('the command palette hides desktop-only commands', async ({ app }) => {
    await openLibraryProject(app);
    await blurEditor(app);
    await app.getByTestId('mobile-palette').tap();
    const input = app.getByTestId('palette-input');
    await expect(input).toBeVisible();

    // Desktop-only commands, plus diagnostics outside Developer Mode.
    for (const desktopOnly of ['New Window', 'Toggle Split View', 'Open Directory', 'Check for Updates', 'Run Performance Benchmark', 'Run Scroll+Edit Stability Test']) {
      await input.fill(desktopOnly);
      await expect(app.locator('[data-testid^="palette-result-"]')).toHaveCount(0);
    }
    await input.fill('Import File into Project');
    await expect(app.getByTestId('palette-result-0')).toBeVisible();
  });

  test('on phones the palette input sits at the top, clear of the keyboard', async ({ app }) => {
    test.skip(app.viewportSize()!.width >= 768, 'phone layout only');
    await openLibraryProject(app);
    await blurEditor(app);
    await app.getByTestId('mobile-palette').tap();
    const box = await app.getByTestId('palette-input').boundingBox();
    expect(box!.y).toBeLessThan(app.viewportSize()!.height / 3);
  });

  test('system Back closes the top-most layer before leaving the app', async ({ app }) => {
    const back = () => app.evaluate(() => (window as unknown as ShellTestWindow).__novelistBack());
    await openLibraryProject(app);
    await openChapter(app);
    await blurEditor(app);

    await app.getByTestId('mobile-palette').tap();
    await expect(app.getByTestId('command-palette')).toBeVisible();
    expect(await back()).toBe(true);
    await expect(app.getByTestId('command-palette')).toHaveCount(0);

    if (isCompact(app)) {
      await app.getByTestId('toggle-snapshot').tap();
      await expect(app.getByTestId('panel-sheet')).toBeVisible();
      expect(await back()).toBe(true);
      await expect(app.getByTestId('panel-sheet')).toHaveCount(0);

      await app.getByTestId('mobile-files-button').tap();
      await expect(app.getByTestId('sidebar-drawer-scrim')).toBeVisible();
      expect(await back()).toBe(true);
      await expect(app.getByTestId('sidebar-drawer-scrim')).toHaveCount(0);
    }

    await app.getByTestId('mobile-settings').tap();
    await expect(app.getByTestId('settings-overlay')).toBeVisible();
    expect(await back()).toBe(true);
    await expect(app.getByTestId('settings-overlay')).toHaveCount(0);

    expect(await back()).toBe(false);
  });

  test('system Back dismisses share and publishing layers before leaving the editor', async ({ app, mockState }) => {
    const back = () => app.evaluate(() => (window as unknown as ShellTestWindow).__novelistBack());
    await mockState.setPublishChannels([{ id: 'medium-back-test', name: 'Medium test', platform: 'medium', token: 'mock-token' }]);
    await openLibraryProject(app);
    await openChapter(app);
    await blurEditor(app);
    const share = app.getByTestId('share-menu-pane-1');
    await share.tap();
    await app.keyboard.press('Escape');
    await expect(share).toHaveAttribute('aria-expanded', 'false');
    await expect(share).toBeFocused();
    await share.tap();
    await expect(share).toHaveAttribute('aria-expanded', 'true');
    expect(await back()).toBe(true);
    await expect(share).toHaveAttribute('aria-expanded', 'false');
    expect(await back()).toBe(false);

    await share.tap();
    await app.getByRole('menuitem').filter({ hasText: 'Medium test' }).tap();
    const dialog = app.getByRole('dialog', { name: 'Publish', exact: true });
    await expect(dialog).toBeVisible();
    await app.getByTestId('publish-submit').focus();
    await app.keyboard.press('Tab');
    await expect(dialog.locator('input[value="online"]')).toBeFocused();
    await app.keyboard.press('Shift+Tab');
    await expect(app.getByTestId('publish-submit')).toBeFocused();
    expect(await back()).toBe(true);
    await expect(dialog).toHaveCount(0);
    expect(await back()).toBe(false);
  });

  test('a delayed chapter open respects focus already moved into settings', async ({ app, mockState }) => {
    await openLibraryProject(app);
    await openChapter(app);
    await expect(app.locator('.cm-content')).toBeFocused();
    const chapter = `${MOCK_PROJECT_DIR}/Chapter 2.md`;
    await mockState.setReadFileBlocked(chapter, true);
    if (isCompact(app)) await app.getByTestId('mobile-files-button').tap();
    await app.getByTestId('sidebar-file-Chapter 2.md').tap();
    await app.getByTestId('mobile-settings').tap();
    const settingsControl = app.getByTestId('settings-section-theme');
    await expect(settingsControl).toBeVisible();
    await settingsControl.focus();
    await mockState.setReadFileBlocked(chapter, false);
    await expect.poll(() => activeFilePath(app)).toBe(chapter);
    await app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(settingsControl).toBeFocused();
  });

  test('Back waits for a publish draft to save and keeps its text', async ({ app, mockState }) => {
    const back = () => app.evaluate(() => (window as unknown as ShellTestWindow).__novelistBack());
    await mockState.setPublishChannels([{ id: 'medium-persist-test', name: 'Medium test', platform: 'medium', token: 'mock-token' }]);
    await openLibraryProject(app);
    await openChapter(app);
    await app.getByTestId('share-menu-pane-1').tap();
    await app.getByRole('menuitem').filter({ hasText: 'Medium test' }).tap();
    const dialog = app.getByRole('dialog', { name: 'Publish', exact: true });
    await expect(dialog).toBeVisible();
    await mockState.setPublishDraftWritesBlocked(true);
    await app.locator('#pub-title').fill('返回时保留这份发布草稿');
    expect(await back()).toBe(true);
    await expect(dialog).toBeVisible();
    expect(await back()).toBe(true);
    await expect(dialog).toBeVisible();
    await mockState.setPublishDraftWritesBlocked(false);
    await expect(dialog).toHaveCount(0);
    await app.getByTestId('share-menu-pane-1').tap();
    await app.getByRole('menuitem').filter({ hasText: 'Medium test' }).tap();
    await expect(app.locator('#pub-title')).toHaveValue('返回时保留这份发布草稿');
    // No publish action is invoked by any of the close/reopen paths.
    expect((await mockState.getInvokeCalls()).filter(c => c.command.startsWith('publish_to_'))).toHaveLength(0);
  });

  test('publish controls stay usable when a phone keyboard shrinks the visual viewport', async ({ app, mockState, mockPlatform }, testInfo) => {
    await mockState.setPublishChannels([{ id: 'medium-layout-test', name: 'Medium test', platform: 'medium', token: 'mock-token' }]);
    await app.setViewportSize({ width: 354, height: 844 });
    await openLibraryProject(app);
    await openChapter(app);
    await app.getByTestId('share-menu-pane-1').tap();
    await app.getByRole('menuitem').filter({ hasText: 'Medium test' }).tap();
    const dialog = app.getByRole('dialog', { name: 'Publish', exact: true });
    await expect(dialog).toBeVisible();
    const minimum = mockPlatform === 'android' ? 48 : 44;
    const close = dialog.locator('.close-button');
    for (const button of [close, app.getByTestId('publish-submit')]) {
      const box = await button.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(minimum - 0.1);
      expect(box!.height).toBeGreaterThanOrEqual(minimum - 0.1);
    }
    expect(await app.locator('#pub-title').evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await app.evaluate(() => document.documentElement.style.setProperty('--novelist-vv-height', '360px'));
    const box = await dialog.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(360.1);
    await expect(close).toBeInViewport();
    await app.screenshot({ path: testInfo.outputPath('publish-keyboard-layout.png') });
    await close.tap();
    await expect(dialog).toHaveCount(0);
  });

  test('backgrounding the app flushes the edited chapter', async ({ app, mockState }) => {
    await openLibraryProject(app);
    await openChapter(app);
    await setActiveDocument(app, '# 第一章\n\n离线写下的段落。\n', 0, 0);
    await app.locator('.cm-content').press('End');
    await app.keyboard.type('续写');

    await setVisibility(app, 'hidden');
    await expect.poll(async () => (await mockState.getWrittenFiles())[CHAPTER_1] ?? '').toContain('续写');
    await setVisibility(app, 'visible');
  });

  test('exports the project as a zip through the native share sheet', async ({ app }) => {
    await openLibraryProject(app);
    await blurEditor(app);
    await app.getByTestId('mobile-palette').tap();
    await app.getByTestId('palette-input').fill('Export Project');
    await app.getByTestId('palette-result-0').tap();

    await app.getByTestId('export-share-project-zip').tap();
    await expect.poll(() => app.evaluate(() => (window as unknown as ShellTestWindow).__TAURI_MOCK_STATE__.sharedFiles))
      .toEqual([{ path: '/mock/cache/exports/novelist-test-project-20261028-120000.zip', mimeType: 'application/zip' }]);
  });

  test('imports a project archive from the welcome screen and opens its chapter', async ({ app }) => {
    const chooser = app.waitForEvent('filechooser');
    await app.getByTestId('welcome-import-project').tap();
    await (await chooser).setFiles({
      name: 'Old Draft.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from(Uint8Array.from(atob(PROJECT_ZIP_BASE64), (ch) => ch.charCodeAt(0))) as never,
    });

    // The imported project opens with its chapter in the file tree; the
    // drawer is already open on compact layouts because no file was restored.
    // The library folder name is chosen by the importer, so the root is read
    // from the opened chapter rather than pinned.
    await expect(app.getByTestId('app-layout')).toBeVisible();
    await app.getByTestId('sidebar-file-第一章.md').tap();
    await expect.poll(() => activeFilePath(app)).toMatch(/\/第一章\.md$/);
    const chapterPath = (await activeFilePath(app))!;
    const importedRoot = chapterPath.slice(0, -'/第一章.md'.length);
    expect(importedRoot).not.toBe(MOCK_PROJECT_DIR);
    await expect.poll(() => activeDocument(app)).toBe('# 第一章\n\n雨夜里，旧稿重新开始。\n');

    // It is now a library project, displayed under its project.toml name
    // (not the archive or folder name).
    await blurEditor(app);
    if (isCompact(app)) await app.getByTestId('mobile-files-button').tap();
    await app.getByTestId('sidebar-switch-btn').tap();
    const imported = app.getByTestId('project-switcher-library-0');
    await expect(imported).toContainText('旧稿');
    await expect(imported).not.toContainText('Old Draft');
    // …and it is the project currently open (switcher check mark).
    await expect(imported).toContainText('✓');
  });
});
