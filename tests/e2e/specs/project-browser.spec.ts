import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/app-fixture';

/**
 * [contract] Welcome "All Projects": browse the remembered projects folder
 * plus recent projects, with name filter, sorting and pagination.
 */

const WRITING = '/Users/writer/Documents/Writing';
const BASE_TIME = Date.parse('2026-10-01T00:00:00Z');

/** 25 numbered drafts (书稿 1…25), one named project and one plain folder. */
function folderProjects() {
  const drafts = Array.from({ length: 25 }, (_, i) => ({
    path: `${WRITING}/draft-${i + 1}`,
    name: `书稿 ${i + 1}`,
    folder_name: `draft-${i + 1}`,
    is_project: true,
    modified_at: BASE_TIME + (i + 1) * 60_000,
  }));
  return [
    ...drafts,
    { path: `${WRITING}/yan`, name: '燕归春事晚', folder_name: 'yan', is_project: true, modified_at: BASE_TIME + 3_600_000 },
    { path: `${WRITING}/archive`, name: 'archive', folder_name: 'archive', is_project: false, modified_at: BASE_TIME - 60_000 },
  ];
}

async function seedFolder(page: Page, folder: string | null = WRITING) {
  await page.evaluate(({ folder, writing, projects }) => {
    if (folder) localStorage.setItem('__novelist_mock_projects_folder__', JSON.stringify(folder));
    localStorage.setItem('__novelist_mock_folder_projects__', JSON.stringify({ [writing]: projects }));
  }, { folder, writing: WRITING, projects: folderProjects() });
  await page.reload();
  await page.waitForSelector('#app > *');
}

async function openAllTab(page: Page) {
  await page.getByTestId('welcome-tab-all').click();
  await expect(page.getByTestId('project-browser')).toBeVisible();
}

async function names(page: Page): Promise<string[]> {
  return page.getByTestId('project-browser-list').locator('.row-name').allTextContents();
}

test.describe('[contract] Welcome project browser', () => {
  test('lists folder and recent projects in pages of 12 with prev/next and a page indicator', async ({ app }) => {
    await seedFolder(app);
    await openAllTab(app);

    await expect(app.getByTestId('project-browser-folder')).toContainText('~/Documents/Writing');
    // 27 folder entries + 3 recent projects outside the folder.
    await expect(app.getByTestId('project-browser-count')).toHaveText('30 projects');
    const indicator = app.getByTestId('project-browser-pagination-indicator');
    await expect(indicator).toHaveText('Page 1 of 3');
    await expect(app.getByTestId('project-browser-list').locator('li')).toHaveCount(12);
    await expect(app.getByTestId('project-browser-pagination-prev')).toBeDisabled();

    // Default sort: recently opened first, then the rest by folder time.
    expect((await names(app)).slice(0, 5)).toEqual(['Test Novel', 'Another Story', 'Third Draft', '燕归春事晚', '书稿 25']);
    await expect(app.getByTestId('project-browser-item-0')).toContainText('Recent');

    await app.getByTestId('project-browser-pagination-next').click();
    await expect(indicator).toHaveText('Page 2 of 3');
    await app.getByTestId('project-browser-pagination-next').click();
    await expect(indicator).toHaveText('Page 3 of 3');
    await expect(app.getByTestId('project-browser-list').locator('li')).toHaveCount(6);
    await expect(app.getByTestId('project-browser-pagination-next')).toBeDisabled();
    // The plain folder is listed (and openable) but marked as such.
    const lastRow = app.getByTestId('project-browser-list').locator('li').last();
    await expect(lastRow).toContainText('archive');
    await expect(lastRow).toContainText('Folder');

    await app.getByTestId('project-browser-pagination-prev').click();
    await expect(indicator).toHaveText('Page 2 of 3');
  });

  test('is keyboard accessible: tabs with arrow keys, pages with PageUp/PageDown, Enter opens the first match', async ({ app, mockState }) => {
    await seedFolder(app);
    const recentTab = app.getByTestId('welcome-tab-recent');
    await expect(recentTab).toHaveAttribute('aria-selected', 'true');
    await recentTab.focus();
    await app.keyboard.press('ArrowRight');
    await expect(app.getByTestId('welcome-tab-all')).toBeFocused();
    await expect(app.getByTestId('welcome-tab-all')).toHaveAttribute('aria-selected', 'true');
    await expect(app.getByTestId('project-browser')).toBeVisible();

    await app.getByTestId('project-browser-item-0').focus();
    await app.keyboard.press('PageDown');
    await expect(app.getByTestId('project-browser-pagination-indicator')).toHaveText('Page 2 of 3');
    await app.keyboard.press('PageUp');
    await expect(app.getByTestId('project-browser-pagination-indicator')).toHaveText('Page 1 of 3');

    // Tab order reaches the pager buttons, which activate with the keyboard.
    await app.getByTestId('project-browser-pagination-next').focus();
    await app.keyboard.press('Enter');
    await expect(app.getByTestId('project-browser-pagination-indicator')).toHaveText('Page 2 of 3');

    await app.getByTestId('project-browser-search').fill('燕归');
    await app.getByTestId('project-browser-search').press('Enter');
    await expect(app.getByTestId('welcome-screen')).toHaveCount(0);
    const watched = (await mockState.getInvokeCalls()).filter((call) => call.command === 'detect_project').map((call) => call.args.dirPath);
    expect(watched).toContain(`${WRITING}/yan`);
  });

  test('sorts by numeric/CJK-aware name and last modified, resetting to page 1', async ({ app }) => {
    await seedFolder(app);
    await openAllTab(app);
    const indicator = app.getByTestId('project-browser-pagination-indicator');
    await app.getByTestId('project-browser-pagination-next').click();
    await expect(indicator).toHaveText('Page 2 of 3');

    await app.getByTestId('project-browser-sort').selectOption('name');
    await expect(indicator).toHaveText('Page 1 of 3');
    // 书稿 2 sorts before 书稿 10 (sidebar compare), not lexically.
    expect((await names(app)).slice(0, 4)).toEqual(['书稿 1', '书稿 2', '书稿 3', '书稿 4']);
    await app.getByTestId('project-browser-pagination-next').click();
    expect((await names(app)).slice(0, 2)).toEqual(['书稿 13', '书稿 14']);

    await app.getByTestId('project-browser-sort').selectOption('modified');
    await expect(indicator).toHaveText('Page 1 of 3');
    expect((await names(app)).slice(0, 3)).toEqual(['燕归春事晚', '书稿 25', '书稿 24']);

    // The choice is remembered for the next visit.
    await app.reload();
    await app.waitForSelector('#app > *');
    await expect(app.getByTestId('project-browser')).toBeVisible();
    await expect(app.getByTestId('project-browser-sort')).toHaveValue('modified');
  });

  test('filters by name (CJK, case-insensitive) and resets to page 1', async ({ app }) => {
    await seedFolder(app);
    await openAllTab(app);
    await app.getByTestId('project-browser-pagination-next').click();
    await app.getByTestId('project-browser-pagination-next').click();
    await expect(app.getByTestId('project-browser-pagination-indicator')).toHaveText('Page 3 of 3');

    const search = app.getByTestId('project-browser-search');
    await search.fill('书稿 1');
    // Every term must match: 书稿 1, 10–19 and 21 — 12 rows, one page, no pager.
    await expect(app.getByTestId('project-browser-count')).toHaveText('12 projects');
    await expect(app.getByTestId('project-browser-pagination')).toHaveCount(0);
    await expect(app.getByTestId('project-browser-item-0')).toBeVisible();

    await search.fill('TEST novel');
    expect(await names(app)).toEqual(['Test Novel']);

    await search.fill('春事');
    expect(await names(app)).toEqual(['燕归春事晚']);

    await search.fill('不存在的项目');
    await expect(app.getByTestId('project-browser-no-match')).toContainText('不存在的项目');

    await search.fill('');
    await expect(app.getByTestId('project-browser-pagination-indicator')).toHaveText('Page 1 of 3');
  });

  test('choosing a projects folder remembers it in settings and lists it', async ({ app, mockState }) => {
    await seedFolder(app, null);
    await openAllTab(app);
    // Without a folder the recent projects are still browsable.
    await expect(app.getByTestId('project-browser-count')).toHaveText('3 projects');
    await app.evaluate((folder) => localStorage.setItem('__novelist_mock_dialog_open__', JSON.stringify(folder)), WRITING);

    await app.getByTestId('project-browser-choose-folder').click();
    await expect(app.getByTestId('project-browser-count')).toHaveText('30 projects');
    const calls = await mockState.getInvokeCalls();
    expect(calls.filter((call) => call.command === 'set_projects_folder').map((call) => call.args.path)).toEqual([WRITING]);
    expect(calls.filter((call) => call.command === 'list_folder_projects').map((call) => call.args.parent)).toEqual([WRITING]);

    await app.reload();
    await app.waitForSelector('#app > *');
    await expect(app.getByTestId('project-browser-folder')).toContainText('~/Documents/Writing');
    await expect(app.getByTestId('project-browser-count')).toHaveText('30 projects');
  });
});
