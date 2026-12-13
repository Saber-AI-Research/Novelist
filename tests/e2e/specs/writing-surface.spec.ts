import { test, expect, openRecentProject } from '../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../fixtures/mock-data';

test.describe('Writing Surface & Ishmael Workspace', () => {
  test.beforeEach(async ({ app }) => {
    await openRecentProject(app);
  });

  test('uses floating book/chapter capsule, hides line numbers by default, and expands into tabs on second file', async ({ app }) => {
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await app.locator('.cm-editor').waitFor({ state: 'visible', timeout: 5000 });

    const tabBar = app.getByTestId('tab-bar');
    await expect(tabBar).toBeVisible();
    await expect(tabBar).toContainText('Test Novel');
    await expect(tabBar).toContainText('Chapter 1');

    // Line numbers and active-line gutter are opt-in and hidden by default.
    await expect(app.locator('.cm-lineNumbers')).toHaveCount(0);

    // Paper sheet mode is active by default on desktop.
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.dataset.pageMode ?? ''),
    ).toBe('page');

    // Dashed "+ Add Chapter" CTA and daily words footer live in the left sidebar.
    await expect(app.getByTestId('sidebar-add-chapter')).toBeVisible();
    await expect(app.getByTestId('sidebar-daily-footer')).toBeVisible();

    // Opening a second chapter switches smoothly to multi-tab view.
    await app.getByTestId('sidebar-file-Chapter 2.md').click();
    await expect(app.locator('[data-testid^="tab-Chapter 1"]')).toBeVisible();
    await expect(app.locator('[data-testid^="tab-Chapter 2"]')).toBeVisible();
  });

  test('WRITING SURFACE drawer live-updates column width, typography, page mode, prose focus, and typewriter guide', async ({ app }) => {
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await app.locator('.cm-editor').waitFor({ state: 'visible', timeout: 5000 });

    // Open the WRITING SURFACE accordion drawer.
    await app.getByTestId('sidebar-drawer-toggle-writing-surface').click();

    // Adjust Column width slider -> updates CSS variable & computed max-width.
    const columnSlider = app.getByTestId('surface-slider-column');
    await expect(columnSlider).toBeVisible();
    await columnSlider.evaluate((el: HTMLInputElement) => {
      el.value = '880';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.style.getPropertyValue('--novelist-editor-max-width').trim()),
    ).toBe('880px');

    // Adjust Zoom slider -> updates font-size CSS variable.
    const zoomSlider = app.getByTestId('surface-slider-zoom');
    await zoomSlider.evaluate((el: HTMLInputElement) => {
      el.value = '20';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.style.getPropertyValue('--novelist-editor-font-size').trim()),
    ).toBe('20px');

    // Formatting & Display controls.
    await app.getByTestId('surface-spacing-2.0').click();
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.style.getPropertyValue('--novelist-editor-line-height').trim()),
    ).toBe('2');

    await app.getByTestId('surface-justify-justify').click();
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.style.getPropertyValue('--novelist-editor-text-align').trim()),
    ).toBe('justify');

    await app.getByTestId('surface-paragraphs-indented').click();
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.dataset.paragraphStyle ?? ''),
    ).toBe('indented');
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.style.getPropertyValue('--novelist-editor-text-indent').trim()),
    ).toBe('2em');

    await app.getByTestId('surface-page-flat').click();
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.dataset.pageMode ?? ''),
    ).toBe('flat');

    await app.getByTestId('surface-page-page').click();
    await expect.poll(() =>
      app.evaluate(() => document.documentElement.dataset.pageMode ?? ''),
    ).toBe('page');

    // Focus modes across multi-paragraph English + CJK prose.
    const cmContent = app.locator('.cm-content');
    await cmContent.click();
    await app.keyboard.press('Meta+a');
    await app.keyboard.type('First sentence here. Second sentence follows.\n\n第二段内容。还有下一句。');

    // Place cursor in paragraph 1 ("First sentence here.")
    await app.keyboard.press('Meta+ArrowUp');
    await app.keyboard.press('ArrowRight');

    await app.getByTestId('surface-focus-paragraph').click();
    await expect(app.locator('.cm-novelist-focus-dim').first()).toBeVisible();

    await app.getByTestId('surface-focus-sentence').click();
    await expect(app.locator('.cm-novelist-focus-dim-inline').first()).toBeVisible();

    await app.getByTestId('surface-focus-both').click();
    await expect(app.locator('.cm-novelist-focus-dim').first()).toBeVisible();
    await expect(app.locator('.cm-novelist-focus-mid-inline').first()).toBeVisible();

    await app.getByTestId('surface-focus-off').click();
    await expect(app.locator('.cm-novelist-focus-dim')).toHaveCount(0);
    await expect(app.locator('.cm-novelist-focus-dim-inline')).toHaveCount(0);

    // Typewriter focal guide & transient HUD.
    await app.getByTestId('surface-typewriter-guide').click();
    await expect(app.getByTestId('typewriter-guide-line')).toBeVisible();
    await expect(app.getByTestId('writing-aid-hud')).toBeVisible();
  });

  test('THEME drawer switches themes and Settings toggles line numbers on demand', async ({ app }) => {
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await app.locator('.cm-editor').waitFor({ state: 'visible', timeout: 5000 });

    // Switch theme via bottom drawer.
    await app.getByTestId('sidebar-drawer-toggle-theme').click();
    await app.getByTestId('sidebar-theme-dark').click();
    await expect.poll(() =>
      app.evaluate(() => localStorage.getItem('novelist-theme')),
    ).toBe('dark');

    await app.getByTestId('sidebar-theme-light').click();
    await expect.poll(() =>
      app.evaluate(() => localStorage.getItem('novelist-theme')),
    ).toBe('light');

    // Opt into line numbers via Settings -> Editor.
    await app.getByTestId('sidebar-settings-btn').click();
    const editorNav = app.locator('[data-testid="settings-nav-editor"]');
    if (await editorNav.count()) {
      await editorNav.click();
    }
    const lineNumSwitch = app.getByTestId('settings-line-numbers');
    await lineNumSwitch.scrollIntoViewIfNeeded();
    await lineNumSwitch.click();

    // Close settings (Escape) and verify line numbers appear cleanly.
    await app.keyboard.press('Escape');
    await expect(app.locator('.cm-lineNumbers')).toHaveCount(1);
  });

  test('keeps outline only on the right, renders draft notes as plain markdown, shows recovery diff, and ignores Ctrl+digit on macOS', async ({ app, appKeys, browserName }) => {
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await app.locator('.cm-editor').waitFor({ state: 'visible', timeout: 5000 });

    // 1. Outline is removed from left sidebar and lives on the right rail only.
    await expect(app.getByTestId('sidebar-drawer-outline')).toHaveCount(0);
    await app.locator('.rail-tab', { hasText: 'Outline' }).click();
    await expect(app.getByTestId('outline-panel')).toBeVisible();

    // 2. Draft panel stays plain markdown without page-sheet borders/margins or line-number gutter.
    await app.locator('.rail-tab', { hasText: 'Draft' }).click();
    const draftEditor = app.getByTestId('draft-note-editor');
    await expect(draftEditor).toBeVisible();
    await expect(draftEditor.locator('.cm-lineNumbers')).toHaveCount(0);
    const draftStyles = await draftEditor.locator('.cm-content').evaluate((el) => {
      const s = getComputedStyle(el);
      return { borderTopWidth: s.borderTopWidth, paddingLeft: s.paddingLeft };
    });
    expect(draftStyles).toEqual({ borderTopWidth: '0px', paddingLeft: '12px' });

    const mainSheetStyles = await app.locator('[data-testid="editor-container"] .cm-content').evaluate((el) => {
      const s = getComputedStyle(el);
      return { borderTopWidth: s.borderTopWidth, paddingLeft: parseFloat(s.paddingLeft) };
    });
    expect(mainSheetStyles.borderTopWidth).toBe('1px');
    expect(mainSheetStyles.paddingLeft).toBeGreaterThanOrEqual(24);

    // 3. Crash recovery banner explicitly names both kept versions and offers a CJK-aware comparison panel.
    await app.evaluate(async (dir) => {
      await (window as any).__TAURI_INTERNALS__.invoke('write_draft_note', {
        projectDir: dir,
        filePath: `${dir}/Chapter 3.md.~recovery`,
        content: '# Chapter 3\n\n被放弃的旧恢复草稿。',
      });
      await (window as any).__TAURI_INTERNALS__.invoke('write_draft_note', {
        projectDir: dir,
        filePath: `${dir}/Chapter 2.md.~recovery`,
        content: '# Chapter 2\n\n恢复后的新增中文段落。',
      });
    }, MOCK_PROJECT_DIR);

    await app.getByTestId('sidebar-file-Chapter 3.md').click();
    await expect(app.getByTestId('recovery-banner')).toBeVisible();
    await expect(app.getByTestId('recovery-discard')).toContainText('Keep Current File');
    await expect(app.getByTestId('recovery-accept')).toContainText('Keep Recovery Draft');
    await app.getByTestId('recovery-discard').click();
    await expect(app.getByTestId('recovery-banner')).toHaveCount(0);
    await expect(app.locator('[data-testid="editor-container"] .cm-content')).toContainText('这是第三章的内容。');
    await expect(app.locator('[data-testid="editor-container"] .cm-content')).not.toContainText('被放弃的旧恢复草稿。');

    await app.getByTestId('sidebar-file-Chapter 2.md').click();
    await expect(app.getByTestId('recovery-banner')).toBeVisible();
    await expect(app.getByTestId('recovery-toggle-diff')).toContainText('Compare Versions');

    await app.getByTestId('recovery-toggle-diff').click();
    const diffPanel = app.getByTestId('recovery-diff-panel');
    await expect(diffPanel).toBeVisible();
    await expect(app.getByTestId('recovery-card-current')).toContainText('Keep Current File');
    await expect(app.getByTestId('recovery-card-draft')).toContainText('Keep Recovery Draft');
    await expect(diffPanel).toContainText(/Lines 1–\d+/);
    await expect(diffPanel).not.toContainText('@@');
    await expect(diffPanel).toContainText('恢复后的新增中文段落。');

    await app.getByTestId('recovery-accept').click();
    await expect(app.getByTestId('recovery-banner')).toHaveCount(0);
    await expect(app.locator('[data-testid="editor-container"] .cm-content')).toContainText('恢复后的新增中文段落。');

    // 4. On macOS (WebKit Desktop Safari), Ctrl+2 must not duplicate Cmd+2 project switching.
    if (browserName === 'webkit') {
      await appKeys.press('2', { ctrlKey: true });
      await expect(app.getByTestId('sidebar-switch-btn')).toContainText('Test Novel');
      await expect(app.getByTestId('sidebar-switch-btn')).not.toContainText('Another Story');

      await appKeys.press('2', { metaKey: true });
      await expect(app.getByTestId('sidebar-switch-btn')).toContainText('another-project');
    }
  });
});
