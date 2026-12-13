import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../../fixtures/mock-data';
import { box, documentText, openChapter, setDocument, setSplitWidth, setVisibleHeight } from '../../fixtures/ipad';

/** Menus, dialogs and panels on an iPad: 44pt targets, safe areas, keyboard. */

test.skip(({ mockPlatform, viewport }) => mockPlatform !== 'ios' || (viewport?.width ?? 0) < 700, 'iPad projects only');

const TOUCH = 43.9;

async function expectTouchSized(control: Locator, sides: 'both' | 'height' = 'both') {
  const rect = (await control.boundingBox())!;
  expect(rect.height, `${control} height`).toBeGreaterThanOrEqual(TOUCH);
  if (sides === 'both') expect(rect.width, `${control} width`).toBeGreaterThanOrEqual(TOUCH);
}

/** Put the keyboard up, leaving `share` of the window visible. */
async function raiseKeyboard(app: Page, share = 0.55) {
  const visible = Math.round(app.viewportSize()!.height * share);
  await setVisibleHeight(app, visible);
  await expect(app.locator('html')).toHaveAttribute('data-keyboard', 'open');
  return visible;
}

async function openSidebar(app: Page) {
  const files = app.getByTestId('mobile-files-button');
  if ((await files.getAttribute('aria-expanded')) !== 'true') await files.tap();
  await expect(files).toHaveAttribute('aria-expanded', 'true');
}


test.describe('iPad editor menus', () => {
  test('the slash menu opens inside the area above the keyboard', async ({ app }) => {
    await openChapter(app);
    const lines = Array.from({ length: 60 }, (_, i) => `第${i + 1}行`).join('\n');
    await setDocument(app, `${lines}\n`, lines.length + 1);
    const visible = await raiseKeyboard(app);
    await app.locator('.cm-content').first().focus();
    await app.keyboard.type('/');
    const menu = app.locator('.cm-slash-menu');
    await expect(menu).toBeVisible();
    await expect.poll(async () => { const rect = (await menu.boundingBox())!; return rect.y + rect.height; }).toBeLessThanOrEqual(visible);
    expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(0);
    await expectTouchSized(app.locator('.cm-slash-menu-item').first());

    // The keyboard growing (a CJK candidate bar) moves the open menu too.
    await setVisibleHeight(app, visible - 90);
    await expect.poll(async () => { const rect = (await menu.boundingBox())!; return rect.y + rect.height; }).toBeLessThanOrEqual(visible - 90);

    await app.locator('.cm-slash-menu-item').nth(1).tap();
    await expect(menu).toHaveCount(0);
    expect(await documentText(app)).not.toContain('/');
  });

  test('table controls are touch-sized, delete the table, and let go of the keyboard', async ({ app }) => {
    await openChapter(app);
    await setDocument(app, '前文\n\n| 人物 | 身份 |\n| --- | --- |\n| 林夏 | 记者 |\n\n后文');
    const cell = app.locator('.cm-novelist-rendered-table td').first();
    await cell.tap();
    await expect(cell).toBeFocused();
    expect(parseFloat(await cell.evaluate(el => getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);

    await app.getByTestId('format-hide-keyboard').tap();
    await expect(cell).not.toBeFocused();
    expect(await app.evaluate(() => document.activeElement === document.body)).toBe(true);

    await cell.tap();
    for (const name of ['Insert row below', 'Align center', 'Delete table']) {
      await expectTouchSized(app.locator('.cm-novelist-table-controls').getByRole('button', { name }));
    }
    await app.locator('.cm-novelist-table-controls').getByRole('button', { name: 'Delete table' }).tap();
    await expect.poll(() => documentText(app)).toBe('前文\n\n\n后文');
  });

  test('a task can be ticked beside its small box', async ({ app }) => {
    await openChapter(app);
    await setDocument(app, '开头\n\n- [ ] 修改第一章\n- [ ] 修改第二章\n');
    const second = (await app.locator('.cm-novelist-checkbox-widget').nth(1).boundingBox())!;
    await app.touchscreen.tap(second.x - 12, second.y + second.height / 2);
    await expect.poll(() => documentText(app)).toBe('开头\n\n- [ ] 修改第一章\n- [x] 修改第二章\n');
  });
});

test.describe('iPad safe areas and keyboard', () => {
  test('zen mode writes between the exit button and the keyboard', async ({ app }) => {
    await openChapter(app);
    await app.evaluate(() => (window as unknown as { __test_api__: { toggleZen(): void } }).__test_api__.toggleZen());
    const zen = app.getByTestId('zen-mode');
    await expect(zen).toBeVisible();
    const visible = await raiseKeyboard(app);
    await expect.poll(async () => { const rect = (await zen.boundingBox())!; return rect.y + rect.height; }).toBeLessThanOrEqual(visible + 0.5);
    const exit = (await zen.locator('.zen-exit-btn').boundingBox())!;
    const text = (await zen.locator('.cm-scroller').boundingBox())!;
    expect(exit.y).toBeGreaterThanOrEqual(24);
    expect(exit.height).toBeGreaterThanOrEqual(TOUCH);
    expect(text.y).toBeGreaterThanOrEqual(exit.y + exit.height - 0.5);
    expect(text.y + text.height).toBeLessThanOrEqual(visible + 0.5);
    await zen.locator('.zen-exit-btn').tap();
    await expect(zen).toHaveCount(0);
  });

  test('dialogs keep clear of the status bar and the keyboard', async ({ app }) => {
    await openChapter(app);
    const expectInside = async (dialog: Locator, visible: number) => {
      await expect.poll(async () => (await dialog.boundingBox())!.y).toBeGreaterThanOrEqual(24);
      await expect.poll(async () => { const rect = (await dialog.boundingBox())!; return rect.y + rect.height; }).toBeLessThanOrEqual(visible - 16 + 0.5);
    };
    await app.getByTestId('mobile-settings').tap();
    let visible = await raiseKeyboard(app, 0.42);
    await expectInside(app.getByTestId('settings-dialog'), visible);
    await setVisibleHeight(app, null);
    await app.keyboard.press('Escape');
    await expect(app.getByTestId('settings-dialog')).toHaveCount(0);

    await app.getByTestId('toggle-template').tap();
    await expectTouchSized(app.getByTestId('template-new'));
    await app.getByTestId('template-new').tap();
    visible = await raiseKeyboard(app, 0.42);
    const card = app.locator('.tmpl-card');
    await expectInside(card, visible);
    await expectTouchSized(card.locator('.tmpl-x'));
    await expectTouchSized(app.getByTestId('template-dialog-save'));
  });

  test('a Slide Over palette starts below the multitasking control', async ({ app }) => {
    await openChapter(app);
    await setSplitWidth(app, 375);
    await app.getByTestId('mobile-palette').tap();
    expect((await box(app, 'palette-input')).y).toBeGreaterThanOrEqual(24);
  });
});

test.describe('iPad panels', () => {
  test('the writing surface has draggable sliders and touch-sized segments', async ({ app }) => {
    await openChapter(app);
    await openSidebar(app);
    const header = app.getByTestId('sidebar-drawer-toggle-writing-surface');
    await expectTouchSized(header);
    await header.tap();
    const slider = app.getByTestId('surface-slider-column');
    await slider.scrollIntoViewIfNeeded();
    await expectTouchSized(slider);
    const rect = (await slider.boundingBox())!;
    const width = () => app.evaluate(() => parseInt(document.documentElement.style.getPropertyValue('--novelist-editor-max-width'), 10));
    // Well off the thin track, still on the control.
    await app.touchscreen.tap(rect.x + rect.width - 14, rect.y + 6);
    const wide = await width();
    await app.touchscreen.tap(rect.x + 14, rect.y + rect.height - 6);
    await expect.poll(width).toBeLessThan(wide);

    const sidebar = (await app.locator('.sidebar-inspector').boundingBox())!;
    for (const segment of await app.locator('.surface-seg-btn').all()) {
      await segment.scrollIntoViewIfNeeded();
      await expectTouchSized(segment);
      const seg = (await segment.boundingBox())!;
      expect(seg.x + seg.width).toBeLessThanOrEqual(sidebar.x + sidebar.width + 0.5);
    }
  });

  test('writing stats from the sidebar are not left behind the drawer', async ({ app }) => {
    await openChapter(app);
    await app.getByTestId('panel-toggle-ai-talk').tap();
    await expect(app.getByTestId('ai-talk-panel')).toBeVisible();
    await openSidebar(app);
    await app.getByTestId('sidebar-stats-btn').tap();
    await expect(app.getByTestId('ai-talk-panel')).toHaveCount(0);
    const heading = app.getByText('STATS', { exact: true });
    await expect(heading).toBeVisible();
    await expect.poll(() => heading.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  });

  test('book details are editable by touch, above the keyboard', async ({ app }) => {
    await openChapter(app);
    await openSidebar(app);
    const edit = app.getByTestId('book-meta-edit-btn');
    await expectTouchSized(edit);
    await edit.tap();
    const editor = app.getByTestId('book-meta-editor');
    await expect(editor).toBeVisible();
    const title = editor.locator('input[type=text]').nth(1);
    await title.fill('雨夜来信');
    await expect(app.getByTestId('sidebar-switch-btn')).toContainText('雨夜来信');
    await raiseKeyboard(app, 0.42);
    const done = editor.locator('.book-meta-footer .novelist-btn-primary');
    await done.scrollIntoViewIfNeeded();
    await expectTouchSized(done);
    await done.tap();
    await expect(editor).toHaveCount(0);
  });

  test('a recovery draft can be compared and kept by touch', async ({ app }) => {
    await app.evaluate(async (dir) => {
      await (window as unknown as { __TAURI_INTERNALS__: { invoke(cmd: string, args: unknown): Promise<unknown> } }).__TAURI_INTERNALS__.invoke('write_draft_note', {
        projectDir: dir,
        filePath: `${dir}/Chapter 2.md.~recovery`,
        content: '# Chapter 2\n\n恢复后的新增中文段落。',
      });
    }, MOCK_PROJECT_DIR);
    await openChapter(app);
    await openSidebar(app);
    await app.getByTestId('sidebar-file-Chapter 2.md').tap();
    const banner = app.getByTestId('recovery-banner');
    await expect(banner).toBeVisible();
    for (const id of ['recovery-toggle-diff', 'recovery-discard', 'recovery-accept']) await expectTouchSized(app.getByTestId(id));
    await app.getByTestId('recovery-toggle-diff').tap();
    const diff = app.getByTestId('recovery-diff-panel');
    await expect(diff).toContainText('恢复后的新增中文段落。');
    expect(await diff.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    // The comparison must leave room for the text it is about.
    expect((await app.locator('[data-testid="editor-container"] .cm-scroller').boundingBox())!.height).toBeGreaterThan(120);
    await app.getByTestId('recovery-accept').tap();
    await expect(banner).toHaveCount(0);
    expect(await documentText(app)).toContain('恢复后的新增中文段落。');
  });

  test('tabs and the outline take taps over their full height', async ({ app }) => {
    await openChapter(app);
    await openSidebar(app);
    await app.getByTestId('sidebar-file-Chapter 2.md').tap();
    const bar = await box(app, 'tab-bar');
    const first = await box(app, 'tab-Chapter 1.md');
    for (const y of [bar.y + 3, bar.y + bar.height - 4]) {
      expect(await app.getByTestId('tab-Chapter 1.md').evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), { x: first.x + 14, y })).toBe(true);
    }
    await setDocument(app, '# 甲\n\n一\n\n## 乙\n\n二\n');
    await app.getByTestId('toggle-outline').tap();
    await expectTouchSized(app.locator('.outline-item').first());
  });
});
