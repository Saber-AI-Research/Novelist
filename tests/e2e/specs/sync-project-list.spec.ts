import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/app-fixture';

/**
 * [contract] Settings → Sync → "Projects on WebDAV": remote, linked and
 * local-only projects in one list with a status filter, sorting, pagination
 * and paging past the server listing cap. Nothing is linked automatically.
 */

const ENDPOINT = 'https://dav.example.com/files/writer/';
const WRITING = '/Users/writer/Documents/Writing';
const T0 = Date.parse('2026-10-01T00:00:00Z');

const id = (n: number) => n.toString(16).padStart(64, '0');

/**
 * 15 remote projects (远端 1…15): 1–3 have a linked local copy. The mock
 * serves them in pages of 12, so the last 3 need "Load more".
 */
function remoteProjects() {
  return Array.from({ length: 15 }, (_, i) => ({
    project_id: id(i + 1),
    name: `远端 ${i + 1}`,
    local_project_dir: i < 3 ? `${WRITING}/remote-${i + 1}` : null,
    modified_at: T0 + (i + 1) * 60_000,
  }));
}

function localProjects() {
  return [
    ...Array.from({ length: 4 }, (_, i) => ({
      path: `${WRITING}/local-${i + 1}`,
      name: `本地 ${i + 1}`,
      modified_at: T0 + (100 + i) * 60_000,
      linked: false,
    })),
    { path: `${WRITING}/pending`, name: '待上传', modified_at: null, linked: true },
  ];
}

async function seed(page: Page) {
  await page.evaluate(({ endpoint, writing, remote, local }) => {
    localStorage.setItem('__novelist_mock_webdav__', JSON.stringify({
      endpoint, remote_directory: 'Novelist', username: 'writer', password: '',
      connected_at: '2026-01-01T00:00:00Z', restored: false, secure_credential: false,
    }));
    localStorage.setItem('__novelist_mock_projects_folder__', JSON.stringify(writing));
    localStorage.setItem('__novelist_mock_cloud_projects__', JSON.stringify({ projects: remote, local_projects: local, page_size: 12 }));
  }, { endpoint: ENDPOINT, writing: WRITING, remote: remoteProjects(), local: localProjects() });
  await page.reload();
  await page.waitForSelector('#app > *');
}

async function openCloudProjects(page: Page) {
  await page.evaluate(() => {
    const api: unknown = Reflect.get(window, '__test_api__');
    if (!api || typeof api !== 'object' || !('toggleSettings' in api) || typeof api.toggleSettings !== 'function') throw new Error('App test API unavailable');
    api.toggleSettings();
  });
  await expect(page.getByTestId('settings-dialog')).toBeVisible();
  await page.getByTestId('settings-section-sync').click();
  await page.getByTestId('settings-sync-pane-cloud').click();
  await expect(page.getByTestId('cloud-projects')).toBeVisible();
  await expect(page.getByTestId('cloud-projects-filter')).toBeVisible();
}

async function rowNames(page: Page): Promise<string[]> {
  return page.getByTestId('cloud-projects').getByTestId('cloud-project-name').allTextContents();
}

async function rowStatuses(page: Page): Promise<string[]> {
  return page.getByTestId('cloud-projects').getByTestId('cloud-project').evaluateAll(
    (rows) => rows.map((row) => row.getAttribute('data-status') ?? ''),
  );
}

test.describe('[contract] Sync settings project list', () => {
  test('shows sync state for remote, linked and local-only projects with a status filter', async ({ app, mockState }) => {
    await seed(app);
    await openCloudProjects(app);
    const projects = app.getByTestId('cloud-projects');

    // First server page: 12 remote + 5 local projects.
    await expect(app.getByTestId('cloud-projects-filter-all')).toHaveText('All (17)');
    await expect(app.getByTestId('cloud-projects-filter-synced')).toHaveText('Synced (4)');
    await expect(app.getByTestId('cloud-projects-filter-local')).toHaveText('Local only (4)');
    await expect(app.getByTestId('cloud-projects-filter-remote')).toHaveText('Remote only (9)');
    await expect(app.getByTestId('cloud-projects-status-hint')).toContainText('Not every project syncs');

    await app.getByTestId('cloud-projects-filter-local').click();
    await expect(app.getByTestId('cloud-projects-filter-local')).toHaveAttribute('aria-pressed', 'true');
    expect(await rowNames(app)).toEqual(['本地 1', '本地 2', '本地 3', '本地 4']);
    await expect(projects.getByTestId('cloud-project-status')).toHaveText(Array(4).fill('Local only'));
    await expect(projects.getByTestId('cloud-project-open')).toHaveCount(4);
    await expect(projects.getByTestId('cloud-project-download')).toHaveCount(0);

    await app.getByTestId('cloud-projects-filter-synced').click();
    expect(await rowNames(app)).toEqual(['远端 1', '远端 2', '远端 3', '待上传']);
    await expect(projects.getByTestId('cloud-project-status').last()).toHaveText('Linked, not uploaded yet');

    await app.getByTestId('cloud-projects-filter-remote').click();
    await expect(projects.getByTestId('cloud-project-download')).toHaveCount(9);
    expect(new Set(await rowStatuses(app))).toEqual(new Set(['remote']));

    // Opening a local-only project never links it.
    await app.getByTestId('cloud-projects-filter-local').click();
    await projects.getByTestId('cloud-project-open').first().click();
    const calls = await mockState.getInvokeCalls();
    expect(calls.filter((call) => ['bind_cloud_project', 'sync_now'].includes(call.command))).toEqual([]);
  });

  test('paginates 10 rows per page and resets to page 1 when the filter or sort changes', async ({ app }) => {
    await seed(app);
    await openCloudProjects(app);
    const indicator = app.getByTestId('cloud-projects-pagination-indicator');
    await expect(indicator).toHaveText('Page 1 of 2');
    await expect(app.getByTestId('cloud-projects').getByTestId('cloud-project')).toHaveCount(10);
    await expect(app.getByTestId('cloud-projects-pagination-prev')).toBeDisabled();

    await app.getByTestId('cloud-projects-pagination-next').click();
    await expect(indicator).toHaveText('Page 2 of 2');
    await expect(app.getByTestId('cloud-projects').getByTestId('cloud-project')).toHaveCount(7);
    await expect(app.getByTestId('cloud-projects-pagination-next')).toBeDisabled();

    await app.getByTestId('cloud-projects-sort').selectOption('name');
    await expect(indicator).toHaveText('Page 1 of 2');

    await app.getByTestId('cloud-projects-pagination-next').click();
    await app.getByTestId('cloud-projects-filter-remote').click();
    // 9 remote-only rows fit one page: no pager.
    await expect(app.getByTestId('cloud-projects-pagination')).toHaveCount(0);

    await app.getByTestId('cloud-projects-filter-all').click();
    await app.getByTestId('cloud-projects-pagination-next').click();
    await app.getByTestId('cloud-projects-search').fill('本地');
    await expect(app.getByTestId('cloud-projects-pagination')).toHaveCount(0);
    expect(await rowNames(app)).toEqual(['本地 1', '本地 2', '本地 3', '本地 4']);
    await app.getByTestId('cloud-projects-search').fill('nothing here');
    await expect(app.getByTestId('cloud-projects-no-match')).toBeVisible();
  });

  test('sorts by sync status, numeric/CJK-aware name and last modified', async ({ app }) => {
    await seed(app);
    await openCloudProjects(app);

    // Default: by status — synced, then local only, then remote only.
    await expect(app.getByTestId('cloud-projects-sort')).toHaveValue('status');
    expect(await rowStatuses(app)).toEqual([...Array(4).fill('synced'), ...Array(4).fill('local'), 'remote', 'remote']);

    await app.getByTestId('cloud-projects-sort').selectOption('name');
    // Sidebar order: numbered names first, 远端 9 before 远端 10.
    expect(await rowNames(app)).toEqual(['本地 1', '本地 2', '本地 3', '本地 4', '远端 1', '远端 2', '远端 3', '远端 4', '远端 5', '远端 6']);
    await app.getByTestId('cloud-projects-pagination-next').click();
    expect(await rowNames(app)).toEqual(['远端 7', '远端 8', '远端 9', '远端 10', '远端 11', '远端 12', '待上传']);

    await app.getByTestId('cloud-projects-sort').selectOption('modified');
    expect((await rowNames(app)).slice(0, 6)).toEqual(['本地 4', '本地 3', '本地 2', '本地 1', '远端 12', '远端 11']);
    await app.getByTestId('cloud-projects-pagination-next').click();
    // Unknown change time sorts last.
    expect((await rowNames(app)).at(-1)).toBe('待上传');
  });

  test('reports a partial server listing and loads the next page on request', async ({ app, mockState }) => {
    await seed(app);
    await openCloudProjects(app);
    await expect(app.getByTestId('cloud-projects-partial')).toContainText('Loaded 12 of 15 projects on the server');

    await app.getByTestId('cloud-projects-load-more').click();
    await expect(app.getByTestId('cloud-projects-partial')).toHaveCount(0);
    await expect(app.getByTestId('cloud-projects-filter-all')).toHaveText('All (20)');
    await expect(app.getByTestId('cloud-projects-filter-remote')).toHaveText('Remote only (12)');
    // Local-only projects come with the first page only, never duplicated.
    await expect(app.getByTestId('cloud-projects-filter-local')).toHaveText('Local only (4)');
    const offsets = (await mockState.getInvokeCalls())
      .filter((call) => call.command === 'list_cloud_projects')
      .map((call) => call.args.offset ?? null);
    expect(offsets.at(-1)).toBe(12);
  });
});
