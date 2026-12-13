import { test, expect, openRecentProject } from '../fixtures/app-fixture';

test.describe('Settings Dialog', () => {
  test.beforeEach(async ({ app }) => {
    await openRecentProject(app);
  });

  test('Cmd+, opens settings dialog', async ({ app }) => {
    await app.keyboard.press('Meta+,');

    const settings = app.getByTestId('settings-dialog');
    await expect(settings).toBeVisible({ timeout: 2000 });
    await expect(settings.locator('#settings-font option:checked')).toHaveText('LXGW WenKai Screen');
  });

  test('Escape closes settings dialog', async ({ app }) => {
    await app.keyboard.press('Meta+,');
    const settings = app.getByTestId('settings-dialog');
    await expect(settings).toBeVisible();

    await app.keyboard.press('Escape');
    await expect(settings).not.toBeVisible();
  });

  test('clicking overlay closes settings', async ({ app }) => {
    await app.keyboard.press('Meta+,');
    const overlay = app.getByTestId('settings-overlay');
    await expect(overlay).toBeVisible();

    // Click the overlay (outside the dialog)
    await overlay.click({ position: { x: 10, y: 10 } });
    await expect(app.getByTestId('settings-dialog')).not.toBeVisible({ timeout: 2000 });
  });

  test('settings sections are navigable', async ({ app }) => {
    await app.keyboard.press('Meta+,');
    await expect(app.getByTestId('settings-dialog')).toBeVisible();

    for (const section of ['theme', 'shortcuts', 'editor']) {
      const sectionBtn = app.getByTestId(`settings-section-${section}`);
      await sectionBtn.click();
      await expect(sectionBtn).toHaveCSS('font-weight', '600');
    }
    await expect(app.locator('#settings-size')).toBeVisible();
  });

  test('font size dropdown exists and is interactive', async ({ app }) => {
    await app.keyboard.press('Meta+,');

    const fontSizeSelect = app.locator('#settings-size');
    await expect(fontSizeSelect).toBeEnabled();
    await fontSizeSelect.selectOption('20');
    await expect(fontSizeSelect).toHaveValue('20');
  });

  test('writing tools are directly accessible and opening settings never scans plugins', async ({ app, mockState }) => {
    await app.keyboard.press('Meta+,');
    await expect(app.getByTestId('settings-section-plugins')).toHaveCount(0);
    await app.getByTestId('settings-section-book-translation').click();
    await expect(app.getByTestId('settings-content')).toContainText('Google');
    await app.getByTestId('settings-section-ai-talk').click();
    await expect(app.getByTestId('ai-talk-profile-openai')).toBeVisible();
    expect((await mockState.getInvokeCalls()).map(call => call.command))
      .not.toEqual(expect.arrayContaining(['list_plugins']));
  });

  test('language picker is only visible in the Editor tab', async ({ app }) => {
    await app.evaluate(() => (window as any).__test_api__.toggleSettings());
    await app.getByTestId('settings-dialog').waitFor({ state: 'visible' });

    // Editor is the default section.
    await app.getByTestId('settings-section-editor').click();
    await expect(app.locator('#settings-language')).toBeVisible();

    // Switch to Theme — picker should disappear.
    await app.getByTestId('settings-section-theme').click();
    await expect(app.locator('#settings-language')).toHaveCount(0);

    // Back to Editor — picker returns.
    await app.getByTestId('settings-section-editor').click();
    await expect(app.locator('#settings-language')).toBeVisible();
  });
});
