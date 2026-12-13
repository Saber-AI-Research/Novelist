import type { Page } from '@playwright/test';
import { test, expect } from '../../fixtures/app-fixture';
import { documentText, openChapter } from '../../fixtures/ipad';
import { MOCK_PROJECT_DIR } from '../../fixtures/mock-data';

/**
 * "Open in Novelist" from the Files app or a share sheet, from the moment Rust
 * has staged the document. The native hand-over itself (Info.plist document
 * types, security-scoped copy) needs the device checklist.
 */

const PROJECT_ZIP_BASE64 =
  'UEsDBBQAAAAAAABgXF1i5VtTOQAAADkAAAAWAAAALm5vdmVsaXN0L3Byb2plY3QudG9tbFtwcm9qZWN0XQpuYW1lID0gIuaXp+eovyIKdHlwZSA9ICJub3ZlbCIKdmVyc2lvbiA9ICIxLjAiClBLAwQUAAAIAAAAYFxd0uzuri8AAAAvAAAADAAAAOesrOS4gOeroC5tZCMg56ys5LiA56ugCgrpm6jlpJzph4zvvIzml6fnqL/ph43mlrDlvIDlp4vjgIIKUEsBAhQDFAAAAAAAAGBcXWLlW1M5AAAAOQAAABYAAAAAAAAAAAAAAIABAAAAAC5ub3ZlbGlzdC9wcm9qZWN0LnRvbWxQSwECFAMUAAAIAAAAYFxd0uzuri8AAAAvAAAADAAAAAAAAAAAAAAAgAFtAAAA56ys5LiA56ugLm1kUEsFBgAAAAACAAIAfgAAAMYAAAAAAA==';

type HandedOver =
  | { kind: 'staged'; name: string; text?: string; base64?: string }
  | { kind: 'library'; project_dir: string; path: string }
  | { kind: 'failed'; name: string; error: string };

const handOver = (app: Page, ...documents: HandedOver[]) => app.evaluate((documents) => {
  (window as unknown as { __TAURI_MOCK_STATE__: { handOver(list: unknown[]): void } }).__TAURI_MOCK_STATE__.handOver(documents);
}, documents);

const activePath = (app: Page) => app.evaluate(() =>
  (window as unknown as { __test_api__: { getActiveEditor(): { filePath: string } | null } }).__test_api__.getActiveEditor()?.filePath ?? null);

test.describe('[regression] Open in Novelist', () => {
  test('puts a document into the open project and shows it', async ({ app }) => {
    await openChapter(app);
    await handOver(app, { kind: 'staged', name: '番外.md', text: '# 番外\n\n雪停了。' });
    await expect.poll(() => activePath(app)).toBe(`${MOCK_PROJECT_DIR}/番外.md`);
    expect(await documentText(app)).toContain('雪停了。');
    await expect(app.getByTestId('operation-error')).toHaveCount(0);
  });

  test('keeps a document until a project is open', async ({ app }) => {
    await expect(app.getByTestId('welcome-screen')).toBeVisible();
    await handOver(app, { kind: 'staged', name: '番外.txt', text: '雪停了。' });
    await expect(app.getByTestId('operation-error')).toContainText('番外.txt');

    await app.getByTestId('library-project-0').tap();
    await expect.poll(() => activePath(app)).toBe(`${MOCK_PROJECT_DIR}/番外.txt`);
    await expect(app.getByTestId('operation-error')).toHaveCount(0);
  });

  test('opens a chapter of the library in its own project without copying it', async ({ app }) => {
    const path = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
    await expect(app.getByTestId('welcome-screen')).toBeVisible();
    await handOver(app, { kind: 'library', project_dir: MOCK_PROJECT_DIR, path });
    await expect.poll(() => activePath(app)).toBe(path);
  });

  test('unpacks a project archive and opens it', async ({ app }) => {
    await expect(app.getByTestId('welcome-screen')).toBeVisible();
    await handOver(app, { kind: 'staged', name: '旧稿.zip', base64: PROJECT_ZIP_BASE64 });
    await expect(app.getByTestId('sidebar-file-第一章.md')).toBeAttached();
  });

  test('starts a book project from an EPUB', async ({ app }) => {
    await expect(app.getByTestId('welcome-screen')).toBeVisible();
    await handOver(app, { kind: 'staged', name: '红楼梦.epub', text: 'epub' });
    const dialog = app.getByRole('dialog');
    await expect(dialog).toContainText('红楼梦.epub');
    await expect(dialog.locator('textarea')).toHaveValue(/世界/);
  });

  test('names a document that could not be read', async ({ app }) => {
    await handOver(app, { kind: 'failed', name: '手稿.md', error: 'permission denied' });
    await expect(app.getByTestId('operation-error')).toContainText('手稿.md');
    await expect(app.getByTestId('operation-error')).toContainText('permission denied');
  });
});

test.describe('[regression] publishing without Pandoc', () => {
  test('offers Ghost and WordPress channels on mobile', async ({ app }) => {
    await app.evaluate(() => {
      (window as unknown as { __TAURI_MOCK_STATE__: { setPublishChannels(list: unknown[]): void } }).__TAURI_MOCK_STATE__
        .setPublishChannels([
          { id: 'g', name: 'Editorial Ghost', platform: 'ghost', admin_url: 'https://ghost.example', api_key: 'id:secret' },
          { id: 'w', name: 'Site', platform: 'wordpress_self_hosted', site_url: 'https://wp.example', username: 'a', app_password: 'b' },
        ]);
    });
    await openChapter(app);
    await app.getByTestId('share-menu-pane-1').tap();
    await expect(app.getByRole('menuitem', { name: /Editorial Ghost/ })).toBeVisible();
    await expect(app.getByRole('menuitem', { name: /Publish to Site/ })).toBeVisible();
    // Styled copy still needs Pandoc.
    await expect(app.getByTestId('share-styled-copy')).toHaveCount(0);
  });
});
