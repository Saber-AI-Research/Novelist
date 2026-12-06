import { test, expect, openRecentProject } from './app-fixture';
import { MOCK_PROJECT_DIR } from './mock-data';
import type { Page } from '@playwright/test';
import type { MockFileEntry } from './mock-data';

const FILE = `${MOCK_PROJECT_DIR}/长篇.md`;
const SOURCE = '# 第一章\n\n正文😀。\n# 第二章\n\n中段。\n# 第三章\n\n末尾不加换行';

export function documentSplitUiTests(touch: boolean) {
  async function open(app: Page, mockState: {
    openProject(path: string, files: MockFileEntry[]): Promise<void>;
    setFileContent(path: string, content: string): Promise<void>;
  }, filename = '长篇.md', extra: MockFileEntry[] = []) {
    const path = `${MOCK_PROJECT_DIR}/${filename}`;
    await mockState.openProject(MOCK_PROJECT_DIR, [{ name: filename, path, is_dir: false, size: 4 * 1024 * 1024 }, ...extra]);
    await mockState.setFileContent(path, SOURCE);
    if (touch) await app.getByTestId('library-project-0').click();
    else await openRecentProject(app);
    await app.getByTestId(`sidebar-file-${filename}`).click();
    await expect.poll(() => app.evaluate(() => (window as any).__test_api__.getActiveEditor()?.filePath)).toBe(path);
    await expect(app.getByTestId('readonly-banner')).toBeVisible();
    return path;
  }

  test('publishes complete chunks under the actual unique directory and preserves old output', async ({ app, mockState }, testInfo) => {
    const filename = '中文长篇书稿标题'.repeat(9) + '.md';
    const directory = `${MOCK_PROJECT_DIR}/${filename.slice(0, -3)}-chunks`;
    const prior = `${directory}/part-001.md`;
    await mockState.setFileContent(prior, '既有拆分稿');
    const path = await open(app, mockState, filename, [
      { name: directory.slice(directory.lastIndexOf('/') + 1), path: directory, is_dir: true, size: 0 },
      { name: 'part-001.md', path: prior, is_dir: false, size: 15 },
    ]);
    const banner = app.getByTestId('readonly-banner');
    await banner.getByRole('button', { name: 'Split into Chunks', exact: true }).click();
    const result = app.getByTestId('split-result');
    await expect(result).toHaveAttribute('role', 'status');
    await expect(result).toContainText('-chunks 2/');
    const created = (await mockState.getCreatedFiles()).filter(p => p.endsWith('.md'));
    expect(created).toHaveLength(3);
    expect((await Promise.all(created.map(p => mockState.getFileContent(p)))).join('')).toBe(SOURCE);
    expect(await mockState.getFileContent(path)).toBe(SOURCE);
    expect(await mockState.getFileContent(prior)).toBe('既有拆分稿');
    if (touch) await app.setViewportSize({ width: 320, height: 720 });
    expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await app.screenshot({ path: testInfo.outputPath('split-success.png') });
  });

  test('shows busy state and prevents a duplicate split while creation is pending', async ({ app, mockState }) => {
    await open(app, mockState);
    await app.evaluate(() => {
      const host = window as any;
      host.__SPLIT_TEST__ = { requests: 0, release: () => {} };
      const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
      host.__TAURI_INTERNALS__.invoke = (command: string, args: Record<string, string>) => {
        if (command === 'create_directory') {
          host.__SPLIT_TEST__.requests++;
          return new Promise(resolve => { host.__SPLIT_TEST__.release = () => resolve(original(command, args)); });
        }
        return original(command, args);
      };
    });
    const button = app.getByTestId('readonly-banner').getByRole('button');
    await button.click();
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute('aria-busy', 'true');
    expect(await app.evaluate(() => (window as any).__SPLIT_TEST__.requests)).toBe(1);
    await app.evaluate(() => (window as any).__SPLIT_TEST__.release());
    await expect(app.getByTestId('split-result')).toHaveAttribute('role', 'status');
    await expect(button).toBeEnabled();
  });

  test('stops and reports partial output on the first failed chunk', async ({ app, mockState }, testInfo) => {
    await open(app, mockState);
    const banner = app.getByTestId('readonly-banner');
    await expect(banner).toBeVisible();
    const alerts: string[] = [];
    app.on('dialog', async dialog => { alerts.push(dialog.message()); await dialog.accept(); });
    await app.evaluate(() => {
      const host = window as any;
      host.__SPLIT_TEST__ = { attempts: 0 };
      const original = host.__TAURI_INTERNALS__.invoke.bind(host.__TAURI_INTERNALS__);
      host.__TAURI_INTERNALS__.invoke = (command: string, args: Record<string, string>) => {
        if ((command === 'write_file' && args.path.includes('-chunks/')) || command === 'create_file_with_body') {
          host.__SPLIT_TEST__.attempts++;
          if (host.__SPLIT_TEST__.attempts === 2) return Promise.reject(new Error('Disk full'));
        }
        return original(command, args);
      };
    });
    await banner.getByRole('button', { name: 'Split into Chunks', exact: true }).click();
    await expect.poll(async () => alerts.length > 0 || await app.evaluate(() => !!document.querySelector('[data-testid="split-result"]'))).toBe(true);
    await testInfo.attach('split-outcome.json', { body: JSON.stringify({ alerts, attempts: await app.evaluate(() => (window as any).__SPLIT_TEST__.attempts) }), contentType: 'application/json' });
    const result = app.getByTestId('split-result');
    await expect(result).toBeVisible();
    await expect(result).toHaveAttribute('role', 'alert');
    await expect(result).toContainText('Disk full');
    await expect(result).toContainText('1');
    expect(await app.evaluate(() => (window as any).__SPLIT_TEST__.attempts)).toBe(2);
    expect(await mockState.getFileContent(FILE)).toBe(SOURCE);
    expect(alerts).toEqual([]);
    await expect(banner.getByRole('button', { name: 'Split into Chunks', exact: true })).toBeEnabled();
    await app.screenshot({ path: testInfo.outputPath('split-partial.png') });
  });
}
