import { test, expect, openRecentProject } from '../fixtures/app-fixture';

test.describe('Sidebar', () => {
  test.beforeEach(async ({ app }) => {
    await openRecentProject(app);
  });

  test('sidebar shows project files', async ({ app }) => {
    const sidebar = app.getByTestId('sidebar');
    await expect(sidebar).toBeVisible();

    await expect(sidebar).toContainText('Chapter 1');
    await expect(sidebar).toContainText('Chapter 2');
    await expect(sidebar).toContainText('Notes');
  });

  test('sidebar file rows keep readable desktop sizing', async ({ app }) => {
    const row = app.getByTestId('sidebar-file-Chapter 1.md');
    await expect(row).toBeVisible();

    const metrics = await row.evaluate((el) => {
      const rowStyles = getComputedStyle(el);
      const name = el.querySelector('.tree-name');
      const nameStyles = name ? getComputedStyle(name) : null;
      return {
        fontSize: rowStyles.fontSize,
        lineHeight: rowStyles.lineHeight,
        minHeight: rowStyles.minHeight,
        height: el.getBoundingClientRect().height,
        fontFamily: rowStyles.fontFamily,
        nameFontFamily: nameStyles?.fontFamily ?? '',
      };
    });

    expect(metrics.fontSize).toBe('14px');
    expect(parseFloat(metrics.lineHeight)).toBeGreaterThanOrEqual(18);
    expect(parseFloat(metrics.minHeight)).toBeGreaterThanOrEqual(30);
    expect(metrics.height).toBeGreaterThanOrEqual(30);
    expect(metrics.nameFontFamily).toBe(metrics.fontFamily);
    expect(metrics.fontFamily.toLowerCase()).not.toContain('monospace');
  });

  test('sidebar collapse edge stays compact and visually continuous', async ({ app }) => {
    const toggle = app.getByTestId('sidebar-edge-toggle');
    await expect(toggle).toBeVisible();

    const metrics = await toggle.evaluate((button) => {
      const handle = button as HTMLElement;
      const edge = handle.parentElement as HTMLElement | null;
      const sidebarRegion = document.querySelector('[data-testid="sidebar-region"]') as HTMLElement | null;
      const handleRect = handle.getBoundingClientRect();
      const edgeRect = edge?.getBoundingClientRect();
      const handleStyles = getComputedStyle(handle);
      const edgeStyles = edge ? getComputedStyle(edge) : null;
      const rootStyles = getComputedStyle(document.documentElement);

      return {
        handleWidth: handleRect.width,
        handleHeight: handleRect.height,
        handleBackground: handleStyles.backgroundColor,
        edgeWidth: edgeRect?.width ?? 0,
        edgeBackground: edgeStyles?.backgroundColor ?? '',
        edgeLeft: edgeRect?.left ?? 0,
        sidebarRight: sidebarRegion?.getBoundingClientRect().right ?? 0,
        scrollbarTrack: rootStyles.getPropertyValue('--novelist-scrollbar-track').trim(),
        scrollbarThumb: rootStyles.getPropertyValue('--novelist-scrollbar-thumb').trim(),
      };
    });

    expect(metrics.handleWidth).toBeLessThanOrEqual(12);
    expect(metrics.handleHeight).toBeLessThanOrEqual(28);
    expect(metrics.edgeWidth).toBeLessThanOrEqual(4);
    expect(metrics.edgeBackground).not.toBe('rgba(0, 0, 0, 0)');
    expect(metrics.handleBackground).toBe(metrics.edgeBackground);
    expect(metrics.edgeLeft).toBeCloseTo(metrics.sidebarRight, 1);
    expect(metrics.scrollbarTrack).toContain('color-mix');
    expect(metrics.scrollbarThumb).toContain('color-mix');
  });

  test('toggle sidebar visibility', async ({ app }) => {
    const sidebar = app.getByTestId('sidebar');
    await expect(sidebar).toBeVisible();

    // Use test API to toggle (browser intercepts Meta+B)
    await app.evaluate(() => (window as any).__test_api__.toggleSidebar());
    await expect(sidebar).not.toBeVisible({ timeout: 2000 });

    await app.evaluate(() => (window as any).__test_api__.toggleSidebar());
    await expect(sidebar).toBeVisible({ timeout: 2000 });
  });

  test('clicking a file opens it in editor', async ({ app }) => {
    const fileItem = app.getByTestId('sidebar-file-Chapter 1.md');
    await fileItem.click();

    await expect(app.getByTestId('editor-container')).toBeVisible();
    await expect(app.getByTestId('tab-bar')).toContainText('Chapter 1');
  });

  test('new file button creates a file', async ({ app }) => {
    const newFileBtn = app.getByTestId('sidebar-new-file');
    await newFileBtn.click();

    const input = app.getByTestId('sidebar-input');
    await expect(input).toBeVisible();
    await input.fill('New Chapter.md');
    await input.press('Enter');

    await expect(app.getByTestId('sidebar')).toContainText('New Chapter');
  });

  test('right-click shows context menu', async ({ app }) => {
    const fileItem = app.getByTestId('sidebar-file-Chapter 1.md');
    await fileItem.click({ button: 'right' });

    const contextMenu = app.getByTestId('context-menu');
    await expect(contextMenu).toBeVisible();

    await app.keyboard.press('Escape');
  });

  test('delete waits for unsaved-close confirmation before removing an open dirty file', async ({ app, mockState }) => {
    await app.getByTestId('sidebar-file-Chapter 1.md').click();
    await app.locator('.cm-content').click();
    await app.keyboard.type('draft edit');

    await app.evaluate(() => {
      window.confirm = () => true;
    });

    await app.getByTestId('sidebar-file-Chapter 1.md').click({ button: 'right' });
    await app.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(app.getByTestId('unsaved-changes-dialog')).toBeVisible();
    await app.getByTestId('unsaved-cancel').click();

    expect(await mockState.getDeletedFiles()).toEqual([]);
    await expect(app.getByTestId('tab-bar')).toContainText('Chapter 1');
  });

  test('Shift selects a visible file range and Backspace deletes it from tree focus', async ({ app, mockState }) => {
    const chapter1 = app.getByTestId('sidebar-file-Chapter 1.md');
    const chapter2 = app.getByTestId('sidebar-file-Chapter 2.md');
    const chapter3 = app.getByTestId('sidebar-file-Chapter 3.md');

    await chapter1.click();
    await chapter3.click({ modifiers: ['Shift'] });

    await expect(chapter1).toHaveAttribute('aria-selected', 'true');
    await expect(chapter2).toHaveAttribute('aria-selected', 'true');
    await expect(chapter3).toHaveAttribute('aria-selected', 'true');
    // WebKit reports a focused element as "inactive" while another worker's
    // window holds system focus; the tree's own focus is what matters here.
    await expect.poll(() => chapter3.evaluate(el => el === document.activeElement)).toBe(true);

    await app.evaluate(() => {
      window.confirm = (message) => {
        (window as any).__deleteConfirmation = String(message);
        return true;
      };
    });
    await app.keyboard.press('Backspace');

    await expect.poll(() => mockState.getDeletedFiles()).toEqual([
      '/tmp/novelist-test-project/Chapter 1.md',
      '/tmp/novelist-test-project/Chapter 2.md',
      '/tmp/novelist-test-project/Chapter 3.md',
    ]);
    expect(await app.evaluate(() => (window as any).__deleteConfirmation)).toContain('3 selected items');
    await expect(chapter1).toHaveCount(0);
    await expect(chapter2).toHaveCount(0);
    await expect(chapter3).toHaveCount(0);
  });

  test('folder tree: expand shows children, collapse hides them', async ({ app }) => {
    const folder = app.getByTestId('sidebar-folder-Notes');
    await expect(folder).toBeVisible();

    // Child file is hidden before expand.
    await expect(app.getByTestId('sidebar-file-outline.md')).toHaveCount(0);

    // Click the chevron (the Expand/Collapse button inside the folder row).
    const chevron = folder.getByRole('button', { name: /Expand|Collapse/i });
    await chevron.click();
    await expect(app.getByTestId('sidebar-file-outline.md')).toBeVisible();

    // Collapsing again hides it.
    await chevron.click();
    await expect(app.getByTestId('sidebar-file-outline.md')).toHaveCount(0);
  });

  test('clicking bottom-bar project button opens the switcher popup', async ({ app }) => {
    // Popup is closed by default.
    await expect(app.getByTestId('project-switcher')).toHaveCount(0);

    await app.getByTestId('sidebar-switch-btn').click();

    // After the click, the switcher should be visible and list recent projects.
    const switcher = app.getByTestId('project-switcher');
    await expect(switcher).toBeVisible();
    await expect(switcher).toContainText('Test Novel');
    await expect(switcher).toContainText('Another Story');
  });

  test('switcher popup exposes a pin button that toggles pinned state', async ({ app, mockState }) => {
    await app.getByTestId('sidebar-switch-btn').click();

    // The non-active project "Another Story" is at index 1 (index 0 is the current project).
    // Pin it.
    const pinBtn = app.getByTestId('project-switcher-pin-1');
    await pinBtn.click();

    // Backend state reflects the pin.
    const after = await mockState.getRecentProjects();
    const another = after.find(p => p.name === 'Another Story');
    expect(another?.pinned).toBe(true);
  });

  test('folder tree: drag a root file into a subfolder', async ({ app, mockState }) => {
    const folder = app.getByTestId('sidebar-folder-Notes');
    const chevron = folder.getByRole('button', { name: /Expand|Collapse/i });

    // Expand first.
    await chevron.click();
    await expect(app.getByTestId('sidebar-file-outline.md')).toBeVisible();

    // Drag "Chapter 3.md" (currently at project root) onto Notes folder.
    const rootFile = app.getByTestId('sidebar-file-Chapter 3.md');
    await rootFile.dragTo(folder);

    // Give the reactive refresh a moment, then verify Chapter 3 is now inside Notes.
    // Assertion: Chapter 3.md testid still exists (file-level id is the filename, not the path).
    await expect(app.getByTestId('sidebar-file-Chapter 3.md')).toBeVisible();
    // And the Notes subfolder still shows outline.md.
    await expect(app.getByTestId('sidebar-file-outline.md')).toBeVisible();
    const calls = await mockState.getInvokeCalls();
    expect(calls.filter(call => call.command === 'move_item')).toHaveLength(1);
    expect(calls.filter(call => call.command === 'broadcast_file_renamed')).toHaveLength(0);
  });

  test('file rows show a CJK-aware word count, toggle it off, and mark unsaved files', async ({ app }) => {
    const row = app.getByTestId('sidebar-file-Chapter 1.md');
    // Mock get_writing_stats counts like core count_words_cjk: 16 words.
    await expect(row.getByTestId('sidebar-row-meta')).toHaveText('16');
    await expect(row.getByTestId('sidebar-row-meta')).toHaveAttribute('title', /^16 words · /);
    await expect(row.locator('.tree-name')).toHaveText('Chapter 1');

    await row.click();
    await app.locator('.cm-content').click();
    await app.keyboard.press('End');
    await app.keyboard.type(' 新增');
    await expect(row.locator('.tree-dirty-dot')).toBeVisible();

    await app.getByTestId('sidebar-sort-button').click();
    await app.getByTestId('sidebar-toggle-file-meta').click();
    await expect(row.getByTestId('sidebar-row-meta')).toHaveCount(0);
    const stored = await app.evaluate(() => localStorage.getItem('novelist:sidebar:show-file-meta'));
    expect(stored).toBe('false');
  });

  test('reorders sibling files via drag-and-drop and context menu into synced custom order', async ({ app, mockState }) => {
    const readFileOrder = () =>
      app.locator('[data-testid="sidebar-files"] .tree-file .tree-name').allTextContents();

    await expect.poll(readFileOrder).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3', 'board.kanban']);

    // Drag Chapter 3 above Chapter 1 (upper half of Chapter 1 row).
    const ch1 = app.getByTestId('sidebar-file-Chapter 1.md');
    const ch3 = app.getByTestId('sidebar-file-Chapter 3.md');
    const box = await ch1.boundingBox();
    expect(box).not.toBeNull();
    await ch3.dragTo(ch1, { targetPosition: { x: 24, y: 2 } });

    await expect.poll(readFileOrder).toEqual(['Chapter 3', 'Chapter 1', 'Chapter 2', 'board.kanban']);

    // Context-menu Move Down (also used on mobile/touch) moves Chapter 3 between Chapter 1 and Chapter 2.
    await ch3.click({ button: 'right' });
    await app.getByTestId('context-menu-move-down').click();
    await expect.poll(readFileOrder).toEqual(['Chapter 1', 'Chapter 3', 'Chapter 2', 'board.kanban']);

    // Verify sort menu switched to Custom order and persisted via write_directory_view.
    await app.getByTestId('sidebar-sort-button').click();
    await expect(app.getByTestId('sidebar-sort-custom')).toHaveAttribute('aria-checked', 'true');
    const calls = await mockState.getInvokeCalls();
    const viewWrites = calls.filter(call => call.command === 'write_directory_view');
    expect(viewWrites.length).toBeGreaterThanOrEqual(2);
    expect(viewWrites.at(-1)?.args).toMatchObject({
      sortMode: 'custom',
      customOrder: ['Chapter 1.md', 'Chapter 3.md', 'Chapter 2.md', 'board.kanban'],
    });
  });
});
