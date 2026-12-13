import type { Page } from '@playwright/test';
import { expect } from './app-fixture';
import { MOCK_PROJECT_DIR } from './mock-data';

type EditorWindow = Window & {
  __test_api__: {
    getActiveEditor(): { filePath: string; view: { state: { doc: { toString(): string } } } } | null;
    setActiveEditorDocument(content: string, selection: { anchor: number; head: number }): Promise<void>;
  };
};

export async function openChapter(app: Page) {
  await app.getByTestId('library-project-0').tap();
  await app.getByTestId('sidebar-file-Chapter 1.md').tap();
  await expect.poll(() => app.evaluate(() => (window as unknown as EditorWindow).__test_api__.getActiveEditor()?.filePath))
    .toBe(`${MOCK_PROJECT_DIR}/Chapter 1.md`);
}

export function setDocument(app: Page, content: string, anchor = 0, head = anchor) {
  return app.evaluate(({ content, anchor, head }) =>
    (window as unknown as EditorWindow).__test_api__.setActiveEditorDocument(content, { anchor, head }), { content, anchor, head });
}

export function documentText(app: Page) {
  return app.evaluate(() => (window as unknown as EditorWindow).__test_api__.getActiveEditor()!.view.state.doc.toString());
}

/** iOS keyboard: the visual viewport shrinks, `innerHeight` does not. */
export async function setVisibleHeight(app: Page, height: number | null) {
  await app.evaluate((height) => {
    const viewport = window.visualViewport!;
    if (height === null) Reflect.deleteProperty(viewport, 'height');
    else Object.defineProperty(viewport, 'height', { configurable: true, value: height });
    viewport.dispatchEvent(new Event('resize'));
  }, height);
}

export const box = async (app: Page, testId: string) => (await app.getByTestId(testId).boundingBox())!;

/**
 * Split View or Slide Over: the window narrows, the iPad's screen does not.
 * (Playwright resizes the emulated screen along with the viewport.)
 */
export async function setSplitWidth(app: Page, width: number, height = 834) {
  await app.evaluate(() => {
    Object.defineProperty(window.screen, 'width', { configurable: true, value: 834 });
    Object.defineProperty(window.screen, 'height', { configurable: true, value: 1194 });
  });
  await app.setViewportSize({ width, height });
  await expect(app.locator('html')).toHaveAttribute('data-layout', 'phone');
  await expect(app.locator('html')).toHaveAttribute('data-tablet-device', 'true');
}
