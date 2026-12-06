import { test, expect, openRecentProject } from '../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../fixtures/mock-data';

test.describe('Editor', () => {
  test.beforeEach(async ({ app }) => {
    // Open project and a file
    await openRecentProject(app);

    const fileItem = app.getByTestId('sidebar-file-Chapter 1.md');
    await fileItem.click();
    await app.locator('.cm-editor').waitFor({ state: 'visible', timeout: 5000 });
  });

  test('editor displays file content', async ({ app }) => {
    const cmContent = app.locator('.cm-content');
    await expect(cmContent).toContainText('Chapter 1');
    await expect(cmContent).toContainText('dark and stormy night');
  });

  test('clicking in editor reports the clicked cursor line', async ({ app }) => {
    const targetLine = app.locator('.cm-line').filter({ hasText: 'wind howled' });
    await targetLine.click();

    const cursorLine = await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      if (!view) return -1;
      const pos = view.state.selection.main.head;
      return view.state.doc.lineAt(pos).number;
    });

    expect(cursorLine).toBeGreaterThan(0);
    await expect(app.getByTestId('status-cursor-pos')).toContainText(`Ln ${cursorLine}`);
  });

  test('Command-Shift vertical arrows extend selection to document boundaries on Mac', async ({ app }) => {
    test.skip(!(await app.evaluate(() => /Mac/.test(navigator.platform))), 'macOS shortcut');
    const doc = 'aaaa\nbbbb\ncccc\ndddd\neeee';
    const anchor = 12;
    await app.evaluate(async ({ doc, anchor }) => {
      await (window as any).__test_api__.setActiveEditorDocument(doc, { anchor, head: anchor });
      (window as any).__novelist_view.focus();
    }, { doc, anchor });

    const selection = () => app.evaluate(() => {
      const { anchor, head } = (window as any).__novelist_view.state.selection.main;
      return { anchor, head };
    });

    await app.keyboard.press('Shift+ArrowUp');
    await expect.poll(selection).toEqual({ anchor, head: 7 });
    await app.keyboard.press('Shift+ArrowDown');
    await expect.poll(selection).toEqual({ anchor, head: anchor });
    await app.keyboard.press('Meta+Shift+ArrowUp');
    await expect.poll(selection).toEqual({ anchor, head: 0 });
    await app.keyboard.press('Meta+Shift+ArrowDown');
    await expect.poll(selection).toEqual({ anchor, head: doc.length });
  });

  test('typing inserts text at cursor position', async ({ app }) => {
    const cmEditor = app.locator('.cm-editor');
    await cmEditor.click();

    await app.keyboard.press('Meta+ArrowDown');
    await app.keyboard.press('Enter');
    await app.keyboard.type('New paragraph here');

    const cmContent = app.locator('.cm-content');
    await expect(cmContent).toContainText('New paragraph here');
  });

  test('CJK content renders correctly', async ({ app }) => {
    const fileItem = app.getByTestId('sidebar-file-Chapter 3.md');
    await fileItem.click();

    const cmContent = app.locator('.cm-content');
    await expect(cmContent).toContainText('第三章');
    await expect(cmContent).toContainText('中文测试文本');
  });

  test('math-heavy wrapped lines keep inline formulas selectable and arrow-editable', async ({ app }) => {
    const doc =
      '每根轴携带：**名字**、**类型** $\\tau\\in\\{\\mathrm{par},\\ \\mathrm{red}_M,\\ ' +
      '\\mathrm{batch},\\ \\mathrm{time},\\ \\mathrm{mem}\\}$（$\\mathrm{red}_M$ ' +
      '参数化于交换幺半群 $M$，§5.3）、**层级标记**（logical / execution / physical）。' +
      '空积 $\\mathbf{1}$（单点空间）是张量单位。';
    const mathRanges = Array.from(doc.matchAll(/\$[^$]+\$/g), match => ({
      from: match.index,
      to: match.index + match[0].length,
    }));
    expect(mathRanges).toHaveLength(4);

    await app.evaluate(async ({ source }) => {
      await (window as any).__test_api__.setActiveEditorDocument(source, { anchor: 0, head: 0 });
    }, { source: doc });
    await expect(app.locator('.cm-novelist-math-inline')).toHaveCount(4);

    await app.evaluate(({ anchor, head }) => {
      const view = (window as any).__novelist_view;
      view.dispatch({ selection: { anchor, head } });
    }, {
      anchor: mathRanges[0].from + 1,
      head: mathRanges[2].to - 1,
    });

    await expect(app.locator('.cm-novelist-math-inline')).toHaveCount(1);
    const sourceStyle = await app.locator('.cm-novelist-math-source').first().evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        paddingLeft: style.paddingLeft,
        paddingRight: style.paddingRight,
      };
    });
    expect(sourceStyle).toEqual({ paddingLeft: '0px', paddingRight: '0px' });

    await app.evaluate(({ anchor }) => {
      const view = (window as any).__novelist_view;
      view.dispatch({ selection: { anchor } });
      view.focus();
    }, { anchor: mathRanges[0].from - 1 });

    await app.keyboard.press('ArrowRight');
    await expect.poll(() => app.evaluate(() => (window as any).__novelist_view.state.selection.main.head))
      .toBe(mathRanges[0].from);
    await expect(app.locator('.cm-novelist-math-inline')).toHaveCount(3);

    await app.keyboard.press('ArrowRight');
    await expect.poll(() => app.evaluate(() => (window as any).__novelist_view.state.selection.main.head))
      .toBe(mathRanges[0].from + 1);
  });

  test('external reload is deferred while IME composition is active', async ({ app, mockState }) => {
    // External changes are delivered only after app-events' 1_050 ms debounce.
    // Drive time explicitly so the assertions below run after that delivery
    // point, while composition is still active.
    const pastExternalChangeDebounceMs = 2_000;
    await app.clock.install();
    const filePath = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
    const externalReads = async () => (await mockState.getInvokeCalls())
      .filter(call => call.command === 'read_file' && call.args.path === filePath).length;
    const initialContent = await app.evaluate(() => (window as any).__novelist_view.state.doc.toString());
    const pos = await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      const pos = view.state.doc.toString().indexOf('stormy') + 'stormy'.length;
      view.dispatch({ selection: { anchor: pos } });
      view.contentDOM.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      (window as any).__ime_test_view = view;
      return pos;
    });

    const cleanExternal = '# 第一章\n\n外部合成结束版本。\n';
    await mockState.setFileContent(filePath, cleanExternal);
    const readsBeforeChange = await externalReads();
    await app.clock.pauseAt(await app.evaluate(() => Date.now() + 10));
    await mockState.emitEvent('file-changed', { path: filePath });
    await app.clock.runFor(pastExternalChangeDebounceMs);

    // Deferred, not merely not yet delivered: the debounce has elapsed, yet the
    // composing tab's file was never read.
    expect(await externalReads()).toBe(readsBeforeChange);

    const duringComposition = await app.evaluate(({ expectedPos, expectedContent }) => {
      const view = (window as any).__novelist_view;
      return {
        sameView: view === (window as any).__ime_test_view,
        head: view.state.selection.main.head,
        expectedPos,
        content: view.state.doc.toString(),
        expectedContent,
      };
    }, { expectedPos: pos, expectedContent: initialContent });

    expect(duringComposition.sameView).toBe(true);
    expect(duringComposition.head).toBe(pos);
    expect(duringComposition.content).toBe(initialContent);
    await expect(app.getByRole('dialog')).toHaveCount(0);

    await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      view.contentDOM.dispatchEvent(new Event('compositionend', { bubbles: true }));
      delete (window as any).__ime_test_view;
    });
    await app.clock.resume();

    await expect.poll(() => app.evaluate(() => (window as any).__novelist_view.state.doc.toString()))
      .toBe(cleanExternal);

    await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      view.dispatch({ changes: { from: view.state.doc.length, insert: '\n本地未保存内容。' } });
      view.contentDOM.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    const dirtyLocal = `${cleanExternal}\n本地未保存内容。`;
    const dirtyExternal = '# 第一章\n\n外部冲突内容。\n';
    await mockState.setFileContent(filePath, dirtyExternal);
    const readsBeforeConflict = await externalReads();
    await app.clock.pauseAt(await app.evaluate(() => Date.now() + 10));
    await mockState.emitEvent('file-changed', { path: filePath });
    await app.clock.runFor(pastExternalChangeDebounceMs);

    expect(await externalReads()).toBe(readsBeforeConflict);

    await expect(app.getByRole('dialog')).toHaveCount(0);
    expect(await app.evaluate(() => (window as any).__novelist_view.state.doc.toString())).toBe(dirtyLocal);

    await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      view.contentDOM.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    await app.clock.resume();
    const conflict = app.getByRole('dialog');
    await expect(conflict).toBeVisible();
    await expect(conflict).toContainText('Chapter 1.md');
    await expect(conflict.getByRole('button', { name: 'Keep Mine' })).toBeVisible();
    await expect(conflict.getByRole('button', { name: 'Load Theirs' })).toBeVisible();
    expect(await app.evaluate(() => (window as any).__novelist_view.state.doc.toString())).toBe(dirtyLocal);
    await app.screenshot({ path: '.sisyphus/evidence/task-11-ime-conflict.png' });
  });

  test('[regression] Keep Mine writes the typed editor text and marks the tab clean', async ({ app, mockState }) => {
    const filePath = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
    await app.evaluate(() => {
      const view = (window as any).__novelist_view;
      view.dispatch({ selection: { anchor: view.state.doc.length } });
      view.focus();
    });
    // Real typing only marks the tab dirty; the store's copy of the text is
    // still the last save until something syncs it from the view.
    await app.keyboard.type(' 本地修改尚未保存');
    await expect(app.locator('.dirty-dot')).toBeVisible();
    const editorText = await app.evaluate(() => (window as any).__novelist_view.state.doc.toString());
    expect(editorText).toContain('本地修改尚未保存');

    await mockState.setFileContent(filePath, '# 第一章\n\n外部修改。\n');
    await mockState.emitEvent('file-changed', { path: filePath });
    const conflict = app.getByRole('dialog');
    await expect(conflict).toBeVisible();
    await conflict.getByRole('button', { name: 'Keep Mine' }).click();

    await expect(conflict).toHaveCount(0);
    await expect.poll(async () => (await mockState.getWrittenFiles())[filePath]).toBe(editorText);
    await expect(app.locator('.dirty-dot')).toHaveCount(0);
    expect(await app.evaluate(() => (window as any).__novelist_view.state.doc.toString())).toBe(editorText);
  });
});
