import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures/app-fixture';
import type { MockFileEntry } from '../fixtures/mock-data';
import type { ProjectConfig } from '../../../app/lib/ipc/commands';

const PROJECT_DIR = '/mock/chapter-session';
const CHAPTER_PATH = `${PROJECT_DIR}/翻译内容/0001.novtrans`;
const PROJECT_CONFIG: ProjectConfig = {
  project: { name: 'Chapter Session', type: 'book-translation', version: '1.0' },
  outline: { order: ['翻译内容/0001.novtrans'] },
  writing: { daily_goal: 0, auto_save_minutes: 1 },
};

const CHAPTER = JSON.stringify({
  schemaVersion: 1,
  book: { title: 'Demo Book', author: 'Demo Author', sourceLanguage: 'en', targetLanguage: 'zh-CN' },
  chapter: {
    id: 'chapter-0001',
    title: '第一章',
    volume: null,
    index: 1,
    total: 1,
    previousPath: null,
    nextPath: null,
  },
  segments: [
    { id: 'segment-0001', source: 'Hello', translation: '', googleReference: null, llmReference: null },
    { id: 'segment-0002', source: 'World', translation: '', googleReference: null, llmReference: null },
  ],
});

interface SessionMockState {
  openProject(dirPath: string, files: MockFileEntry[]): Promise<void>;
  setProjectConfig(config: ProjectConfig): Promise<void>;
  setFileContent(path: string, content: string): Promise<void>;
}

function translations(content: string | null): string[] {
  if (!content) return [];
  const parsed = JSON.parse(content) as { segments: Array<{ translation: string }> };
  return parsed.segments.map((segment) => segment.translation);
}

function withSecondTranslation(content: string, translation: string): string {
  const parsed = JSON.parse(content) as { segments: Array<{ translation: string }> };
  parsed.segments[1].translation = translation;
  return JSON.stringify(parsed);
}

async function callTestApi(app: Page, name: string, arg?: string): Promise<void> {
  await app.evaluate(([method, value]) => {
    const api = Reflect.get(window, '__test_api__');
    if (!api || typeof api !== 'object') throw new Error('Test API unavailable');
    const fn = Reflect.get(api, method);
    if (typeof fn !== 'function') throw new Error(`${method} unavailable`);
    return fn(value);
  }, [name, arg] as const);
}

/** Open the chapter in pane-1, split, and open the same file in pane-2. */
async function openChapterInBothPanes(app: Page, mockState: SessionMockState) {
  await mockState.openProject(PROJECT_DIR, [
    { name: '翻译内容', path: `${PROJECT_DIR}/翻译内容`, is_dir: true, size: 0 },
    { name: '0001.novtrans', path: CHAPTER_PATH, is_dir: false, size: CHAPTER.length },
  ]);
  await mockState.setProjectConfig(PROJECT_CONFIG);
  await mockState.setFileContent(CHAPTER_PATH, CHAPTER);
  await callTestApi(app, 'openProject', PROJECT_DIR);
  await callTestApi(app, 'openFile', CHAPTER_PATH);
  await expect(app.getByTestId('book-translation-editor')).toBeVisible();

  await callTestApi(app, 'toggleSplit');
  await app.getByText(/Open a file in this pane|在此面板打开文件/).click();
  await callTestApi(app, 'openFile', CHAPTER_PATH);
  const editors = app.getByTestId('book-translation-editor');
  await expect(editors).toHaveCount(2);
  await expect(app.getByTestId('tab-0001.novtrans')).toHaveCount(2);
  return { left: editors.first(), right: editors.last() };
}

test.describe('[regression] shared chapter edits', () => {
  test('Cmd+S writes a chapter immediately, before the idle timer', async ({ app, mockState }) => {
    const { right } = await openChapterInBothPanes(app, mockState);
    const input = right.getByTestId('book-translation-translation-segment-0001');
    await input.click();
    const saved = await input.evaluate(async (element, path) => {
      const textarea = element as HTMLTextAreaElement;
      textarea.value = '立即保存';
      textarea.dispatchEvent(new InputEvent('input', { bubbles: true }));
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true, cancelable: true }));
      // Let the async write finish in the microtask queue without advancing timers.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      const host = window as unknown as { __TAURI_MOCK_STATE__: { writtenFiles: Record<string, string> } };
      return host.__TAURI_MOCK_STATE__.writtenFiles[path];
    }, CHAPTER_PATH);
    expect(translations(saved)).toEqual(['立即保存', '']);
  });

  test('preserves an unannounced disk version until the user chooses it', async ({ app, mockState }) => {
    const { left, right } = await openChapterInBothPanes(app, mockState);
    const external = withSecondTranslation(CHAPTER, '来自电脑的译文');
    await mockState.setFileContent(CHAPTER_PATH, external);
    await left.getByTestId('book-translation-translation-segment-0001').fill('手机上的未保存译文');
    const dialog = app.getByRole('dialog', { name: 'External Change Detected' });
    await expect(dialog).toBeVisible();
    expect(await mockState.getFileContent(CHAPTER_PATH)).toBe(external);
    await expect(left.getByTestId('book-translation-translation-segment-0001')).toHaveValue('手机上的未保存译文');
    await dialog.getByRole('button', { name: 'Decide Later', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(app.getByTestId('external-conflict-notice')).toBeVisible();
    await app.getByTestId('external-conflict-review').click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Load Theirs', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    for (const frame of [left, right]) {
      await expect(frame.getByTestId('book-translation-translation-segment-0001')).toHaveValue('');
      await expect(frame.getByTestId('book-translation-translation-segment-0002')).toHaveValue('来自电脑的译文');
    }
    expect(await mockState.getFileContent(CHAPTER_PATH)).toBe(external);
    await expect(app.locator('[data-testid="tab-0001.novtrans"] .dirty-dot')).toHaveCount(0);
  });
  test('keeps sequential edits from both split panes and marks both tabs saved', async ({ app, mockState }) => {
    const { left, right } = await openChapterInBothPanes(app, mockState);

    await left.getByTestId('book-translation-translation-segment-0001').fill('左侧译文');
    await expect.poll(async () => translations(await mockState.getFileContent(CHAPTER_PATH)))
      .toEqual(['左侧译文', '']);
    await expect(right.getByTestId('book-translation-translation-segment-0001')).toHaveValue('左侧译文');

    await right.getByTestId('book-translation-translation-segment-0002').fill('右侧译文');
    await expect.poll(async () => translations(await mockState.getFileContent(CHAPTER_PATH)))
      .toEqual(['左侧译文', '右侧译文']);
    await expect(left.getByTestId('book-translation-translation-segment-0002')).toHaveValue('右侧译文');
    await expect(right.locator('.save-state.saved')).toBeVisible();
    await expect(app.locator('[data-testid="tab-0001.novtrans"] .dirty-dot')).toHaveCount(0);
  });

  test('a disk change waits for composition, then preserves both versions for review', async ({ app, mockState }) => {
    const { left } = await openChapterInBothPanes(app, mockState);
    const input = left.getByTestId('book-translation-translation-segment-0001');
    await input.focus();
    await input.dispatchEvent('compositionstart');
    await input.evaluate(element => { (element as HTMLTextAreaElement).value = 'ni'; });
    const disk = withSecondTranslation(CHAPTER, '外部改动');
    await mockState.setFileContent(CHAPTER_PATH, disk);
    await mockState.emitEvent('file-changed', { path: CHAPTER_PATH });
    // Cross the 1,050 ms watcher debounce before committing the candidate.
    await app.waitForTimeout(1300);
    await expect(input).toHaveValue('ni');
    await input.evaluate(element => {
      (element as HTMLTextAreaElement).value = '你';
      element.dispatchEvent(new CompositionEvent('compositionend', { data: '你', bubbles: true }));
    });
    await expect(app.getByRole('dialog', { name: 'External Change Detected' })).toBeVisible();
    await expect(input).toHaveValue('你');
    expect(await mockState.getFileContent(CHAPTER_PATH)).toBe(disk);
  });

  test('keeps an IME commit and an edit from the other pane', async ({ app, mockState }) => {
    const { left, right } = await openChapterInBothPanes(app, mockState);
    await expect(app.getByTestId('status-cursor-pos')).toHaveCount(0);
    const composing = left.getByTestId('book-translation-translation-segment-0001');
    await composing.dispatchEvent('compositionstart');
    await composing.evaluate(element => { (element as HTMLTextAreaElement).value = 'ni'; });
    await right.getByTestId('book-translation-translation-segment-0002').fill('世界');
    await expect(composing).toHaveValue('ni');
    await composing.evaluate(element => {
      (element as HTMLTextAreaElement).value = '你好';
      element.dispatchEvent(new CompositionEvent('compositionend', { data: '你好', bubbles: true }));
    });
    await expect.poll(async () => translations(await mockState.getFileContent(CHAPTER_PATH))).toEqual(['你好', '世界']);
    await expect(right.getByTestId('book-translation-translation-segment-0001')).toHaveValue('你好');
  });

  test('saves the latest edits even when a pane closes during the debounce', async ({ app, mockState }) => {
    const { left, right } = await openChapterInBothPanes(app, mockState);
    await left.getByTestId('book-translation-translation-segment-0001').fill('一');
    await right.getByTestId('book-translation-translation-segment-0002').fill('二');
    await callTestApi(app, 'toggleSplit');
    await expect(app.getByTestId('book-translation-editor')).toHaveCount(1);
    await expect.poll(async () => translations(await mockState.getFileContent(CHAPTER_PATH))).toEqual(['一', '二']);
  });
});
