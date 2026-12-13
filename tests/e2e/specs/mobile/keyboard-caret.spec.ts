import type { EditorView } from '@codemirror/view';
import { test, expect } from '../../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../../fixtures/mock-data';

type EditorWindow = Window & {
  __test_api__: {
    getActiveEditor(): { filePath: string; view: EditorView } | null;
    setActiveEditorDocument(content: string, selection: { anchor: number; head: number }): Promise<void>;
  };
};

// Browser geometry regression only; real Android IMEs remain device acceptance.
for (const mode of ['resized-window', 'visual-viewport'] as const) {
  test(`mobile caret stays visible through keyboard ${mode} changes`, async ({ app }) => {
    await app.getByTestId('library-project-0').tap();
    await app.getByTestId('sidebar-file-Chapter 1.md').tap();
    await expect.poll(() => app.evaluate(() => (window as unknown as EditorWindow)
      .__test_api__.getActiveEditor()?.filePath)).toBe(`${MOCK_PROJECT_DIR}/Chapter 1.md`);

    const content = Array.from({ length: 100 }, (_, i) => `第${i + 1}行：键盘弹出后继续写作。`).join('\n');
    await app.evaluate(async content => {
      const api = (window as unknown as EditorWindow).__test_api__;
      await api.setActiveEditorDocument(content, { anchor: 0, head: 0 });
      const view = api.getActiveEditor()!.view;
      const pos = view.state.doc.line(18).to;
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    }, content);

    const caretVisible = () => app.evaluate(() => {
      const view = (window as unknown as EditorWindow).__test_api__.getActiveEditor()!.view;
      const caret = view.coordsAtPos(view.state.selection.main.head);
      const box = view.scrollDOM.getBoundingClientRect();
      const vv = window.visualViewport!;
      return !!caret && caret.top >= Math.max(box.top, vv.offsetTop) &&
        caret.bottom <= Math.min(box.bottom, vv.offsetTop + vv.height);
    });
    await expect.poll(caretVisible).toBe(true);
    const original = app.viewportSize()!;

    for (const height of [380, 310]) {
      if (mode === 'resized-window') {
        await app.setViewportSize({ width: original.width, height });
      } else {
        await app.evaluate(height => {
          Object.defineProperty(window.visualViewport!, 'height', { configurable: true, value: height });
          Object.defineProperty(window.visualViewport!, 'offsetTop', { configurable: true, value: 28 });
          window.visualViewport!.dispatchEvent(new Event('resize'));
          window.visualViewport!.dispatchEvent(new Event('scroll'));
        }, height);
      }
      await expect.poll(caretVisible).toBe(true);
      await app.keyboard.insertText('继续中文输入');
      await expect.poll(caretVisible).toBe(true);
    }

    if (mode === 'resized-window') {
      await app.setViewportSize(original);
    } else {
      await app.evaluate(() => {
        Reflect.deleteProperty(window.visualViewport!, 'height');
        Reflect.deleteProperty(window.visualViewport!, 'offsetTop');
        window.visualViewport!.dispatchEvent(new Event('resize'));
      });
    }
    await expect.poll(caretVisible).toBe(true);
    await expect.poll(() => app.evaluate(() => (window as unknown as EditorWindow).__test_api__
      .getActiveEditor()!.view.state.doc.toString())).toContain('继续中文输入继续中文输入');
    expect(await app.evaluate(() => document.activeElement?.classList.contains('cm-content'))).toBe(true);
  });
}
