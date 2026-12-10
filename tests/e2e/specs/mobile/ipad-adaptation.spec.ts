import { test, expect } from '../../fixtures/app-fixture';
import { box, documentText, openChapter, setDocument, setSplitWidth, setVisibleHeight } from '../../fixtures/ipad';

/**
 * iPad window sizes, on-screen keyboard and trackpad input.
 *
 * The keyboard is simulated the way iOS reports it: only the visual viewport
 * shrinks. Real keyboards, Stage Manager chrome and Apple Pencil still need
 * the device checklist.
 */

test.skip(({ mockPlatform, viewport }) => mockPlatform !== 'ios' || (viewport?.width ?? 0) < 700, 'iPad projects only');

test.describe('iPad window sizes', () => {
  test('every full-screen iPad gets the tablet shell', async ({ app }) => {
    for (const [width, height] of [[744, 1133], [820, 1180], [1024, 1366], [1133, 744], [1194, 834], [1366, 1024], [1600, 1200]]) {
      await app.setViewportSize({ width, height });
      await expect(app.locator('html'), `${width}×${height}`).toHaveAttribute('data-layout', 'tablet');
    }
  });

  test('a half-screen window keeps the iPad text size, a third-screen one fits the phone shell', async ({ app }) => {
    const rootFont = () => app.evaluate(() => getComputedStyle(document.documentElement).fontSize);
    await setSplitWidth(app, 592);
    expect(await rootFont()).toBe('17px');
    await setSplitWidth(app, 375);
    expect(await rootFont()).toBe('14px');
  });

  test('shortening a Stage Manager window is not mistaken for a keyboard', async ({ app }) => {
    await app.setViewportSize({ width: 1194, height: 1000 });
    await openChapter(app);
    await app.setViewportSize({ width: 1194, height: 640 });
    await expect(app.locator('html')).toHaveAttribute('data-keyboard', 'closed');
    await expect(app.getByTestId('mobile-panel-bar')).toBeVisible();
    await expect(app.getByTestId('status-bar')).toBeVisible();
  });

  test('outline and AI Talk never squeeze the text column', async ({ app }) => {
    for (const width of [1133, 1194, 1366]) {
      await app.setViewportSize({ width, height: 834 });
      if (width === 1133) await openChapter(app);
      await app.getByTestId('toggle-outline').tap();
      await expect(app.getByTestId('outline-docked')).toBeVisible();
      await app.getByTestId('panel-toggle-ai-talk').tap();
      await expect(app.getByTestId('ai-talk-panel')).toBeVisible();
      expect((await box(app, 'editor-region')).width, `editor at ${width}`).toBeGreaterThan(540);
      // Only a 13" iPad has room for both; elsewhere the newer panel wins.
      await expect(app.getByTestId('outline-docked')).toHaveCount(width === 1366 ? 1 : 0);
      if (width !== 1366) {
        await app.getByTestId('toggle-outline').tap();
        await expect(app.getByTestId('outline-docked')).toBeVisible();
        await expect(app.getByTestId('ai-talk-panel')).toHaveCount(0);
        await app.getByTestId('toggle-outline').tap();
      }
    }
  });

  test('narrowing the window keeps the open settings section', async ({ app }) => {
    await app.setViewportSize({ width: 820, height: 1180 });
    await openChapter(app);
    await app.getByTestId('mobile-settings').tap();
    await app.getByTestId('settings-section-theme').tap();
    await app.setViewportSize({ width: 507, height: 1180 });
    await expect(app.getByTestId('settings-phone-back')).toBeVisible();
    await expect(app.getByTestId('settings-nav')).toHaveCount(0);
  });
});

test.describe('iPad on-screen keyboard', () => {
  test('dialogs on a 13" iPad stay above the keyboard', async ({ app }) => {
    await app.setViewportSize({ width: 1366, height: 1024 });
    await openChapter(app);
    await app.getByTestId('mobile-palette').tap();
    await expect(app.getByTestId('palette-input')).toBeVisible();
    await setVisibleHeight(app, 560);
    await expect.poll(async () => { const b = await box(app, 'command-palette'); return b.y + b.height; }).toBeLessThanOrEqual(560);
    await expect.poll(() => app.evaluate(() =>
      document.querySelector('.palette-container')!.getBoundingClientRect().bottom)).toBeLessThanOrEqual(560);
  });

  test('a landscape keyboard folds the panel and status bars, then gives them back', async ({ app }) => {
    await app.setViewportSize({ width: 1194, height: 834 });
    await openChapter(app);
    await setDocument(app, '正文');
    await expect(app.getByTestId('mobile-panel-bar')).toBeVisible();
    await setVisibleHeight(app, 414);
    await expect(app.getByTestId('mobile-panel-bar')).toHaveCount(0);
    await expect(app.getByTestId('status-bar')).toBeHidden();
    await expect(app.getByTestId('format-toolbar')).toBeVisible();
    expect((await app.locator('.cm-scroller').first().boundingBox())!.height).toBeGreaterThan(220);
    await setVisibleHeight(app, null);
    await expect(app.getByTestId('mobile-panel-bar')).toBeVisible();
    await expect(app.getByTestId('status-bar')).toBeVisible();
  });
});

test.describe('iPad touch and trackpad', () => {
  test('find and replace opens from the format bar with touch-sized controls', async ({ app }) => {
    await openChapter(app);
    await setDocument(app, '雨夜里，雨停了。');
    await app.getByTestId('format-find-in-document').tap();
    const field = app.locator('.cm-search [name=search]');
    await expect(field).toBeFocused();
    await field.fill('雨');
    await app.locator('.cm-search input[name=replace]').fill('雪');
    const close = app.locator('.cm-search [name=close]');
    for (const control of [close, app.locator('.cm-search [name=next]'), app.locator('.cm-search [name=replaceAll]')]) {
      const rect = (await control.boundingBox())!;
      expect(rect.height).toBeGreaterThanOrEqual(43.9);
      expect(rect.width).toBeGreaterThanOrEqual(43.9);
    }
    await app.locator('.cm-search [name=replaceAll]').tap();
    await expect.poll(() => documentText(app)).toBe('雪夜里，雪停了。');
    await close.tap();
    await expect(app.locator('.cm-search')).toHaveCount(0);
  });

  test('the command palette offers find in the open document', async ({ app }) => {
    await openChapter(app);
    await app.getByTestId('mobile-palette').tap();
    await app.getByTestId('palette-input').fill('Find and Replace');
    await app.getByTestId('palette-result-0').tap();
    await expect(app.locator('.cm-search [name=search]')).toBeFocused();
  });

  test('a secondary click opens the editor menu, a touch leaves the system menu alone', async ({ app }) => {
    await openChapter(app);
    await setDocument(app, '选中这一段。', 0, 4);
    const content = (await app.locator('.cm-content').boundingBox())!;
    const at = { x: content.x + 60, y: content.y + 70 };
    const touchMenuSuppressed = await app.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)!;
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', isPrimary: true }));
      return !target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
    }, at);
    expect(touchMenuSuppressed).toBe(false);
    await expect(app.getByTestId('editor-context-menu')).toHaveCount(0);

    await app.mouse.move(at.x, at.y);
    await app.mouse.click(at.x, at.y, { button: 'right' });
    await expect(app.getByTestId('editor-context-menu')).toBeVisible();
    await expect(app.getByTestId('editor-ctx-block-type')).toBeVisible();
  });

  test('a trackpad can drag rows and move sections; a finger cannot lift them', async ({ app }) => {
    await app.setViewportSize({ width: 1194, height: 834 });
    await openChapter(app);
    await setDocument(app, '# 甲\n\n一\n\n# 乙\n\n二\n');
    const row = app.getByTestId('sidebar-file-Chapter 1.md');
    await expect(row).toHaveAttribute('draggable', 'false');
    await row.hover();
    await expect(row).toHaveAttribute('draggable', 'true');
    await expect(app.getByTestId('tab-Chapter 1.md')).toHaveAttribute('draggable', 'true');

    await app.getByTestId('toggle-outline').tap();
    await app.getByTestId('outline-panel').getByText('乙', { exact: true }).click({ button: 'right' });
    await app.getByTestId('outline-move-section-up').click();
    await expect.poll(() => documentText(app)).toMatch(/^# 乙[\s\S]*# 甲/);

    await app.evaluate(() => window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', isPrimary: true })));
    await expect(row).toHaveAttribute('draggable', 'false');
  });

  test('a finger resizes the docked sidebar and AI Talk', async ({ app }) => {
    await app.setViewportSize({ width: 1366, height: 1024 });
    await openChapter(app);
    const drag = async (testId: string, dx: number) => {
      const handle = app.getByTestId(testId);
      const rect = (await handle.boundingBox())!;
      // Land beside the 4px line to prove the enlarged grab area.
      const x = rect.x + rect.width / 2 + 9;
      const y = rect.y + rect.height / 3;
      await app.evaluate(({ x, y, dx }) => {
        const init = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true };
        document.elementFromPoint(x, y)!.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: x, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: x + dx, clientY: y }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: x + dx, clientY: y }));
      }, { x, y, dx });
    };
    const sidebar = (await box(app, 'sidebar-region')).width;
    await drag('sidebar-resize-handle', 40);
    await expect.poll(async () => Math.round((await box(app, 'sidebar-region')).width)).toBe(Math.round(sidebar) + 40);

    await app.getByTestId('panel-toggle-ai-talk').tap();
    const panel = (await box(app, 'ai-talk-panel')).width;
    await drag('right-panel-resize-handle', -50);
    await expect.poll(async () => Math.round((await box(app, 'ai-talk-panel')).width)).toBe(Math.round(panel) + 50);
  });

  test('Enter in AI Talk breaks the line on the on-screen keyboard only', async ({ app }) => {
    await openChapter(app);
    await app.getByTestId('panel-toggle-ai-talk').tap();
    const input = app.getByTestId('ai-talk-input');
    await input.tap();
    await input.fill('第一行');
    await setVisibleHeight(app, app.viewportSize()!.height - 400);
    await expect(app.locator('html')).toHaveAttribute('data-keyboard', 'open');
    await input.press('End');
    await input.press('Enter');
    expect(await input.inputValue()).toBe('第一行\n');
    await setVisibleHeight(app, null);
    await expect(app.locator('html')).toHaveAttribute('data-keyboard', 'closed');
    await input.fill('第二行');
    await input.press('Enter');
    expect(await input.inputValue()).not.toContain('\n');
  });
});
