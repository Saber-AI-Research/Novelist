import type { Page } from '@playwright/test';
import { test, expect, openRecentProject } from '../fixtures/app-fixture';
import { MOCK_PROJECT_DIR } from '../fixtures/mock-data';

/**
 * [contract] Agent live bridge (MCP phase 2), webview side, against mocked
 * IPC: requests arrive as `agent-bridge-request` events and are answered via
 * `agent_bridge_respond`. Covers the edit-in-editor path (one undoable step,
 * saved, not counted as the author's writing), IME refusal, the Settings
 * toggle and the status-bar indicator.
 */

const FILE = `${MOCK_PROJECT_DIR}/Chapter 1.md`;
type Host = Window & {
  __test_api__: {
    getActiveEditor(): { filePath: string; view: { state: { doc: { toString(): string } } } } | null;
  };
};

let nextId = 100;

async function bridge(_app: Page, mockState: any, method: string, params: Record<string, unknown> = {}) {
  const id = nextId++;
  await mockState.emitEvent('agent-bridge-request', {
    request_id: id,
    target_label: 'main',
    method,
    params: JSON.stringify(params),
  });
  let reply: { ok: boolean; payload: any } | undefined;
  await expect.poll(async () => {
    const calls = await mockState.getInvokeCalls();
    const call = calls.find((c: any) => c.command === 'agent_bridge_respond' && c.args.requestId === id);
    if (call) reply = { ok: call.args.ok, payload: JSON.parse(call.args.payload) };
    return !!call;
  }).toBe(true);
  return reply!;
}

const editorText = (app: Page) =>
  app.evaluate(() => (window as unknown as Host).__test_api__.getActiveEditor()?.view.state.doc.toString());

async function openChapter(app: Page) {
  await openRecentProject(app);
  await app.getByTestId('sidebar-file-Chapter 1.md').click();
  await expect.poll(() => app.evaluate(() => (window as unknown as Host).__test_api__.getActiveEditor()?.filePath)).toBe(FILE);
  await expect(app.locator('.cm-content')).toBeVisible();
}

test.describe('[contract] agent live bridge', () => {
  test('an agent edit lands in the editor as one undoable, saved step', async ({ app, mockState }) => {
    await openChapter(app);
    const state = await bridge(app, mockState, 'state');
    expect(state.ok).toBe(true);
    expect(state.payload.active_path).toBe(FILE);
    expect(state.payload.tabs).toEqual([expect.objectContaining({ path: FILE, editable: true, dirty: false, active: true })]);

    const read = await bridge(app, mockState, 'read', { path: FILE });
    const original: string = read.payload.text;
    const at = original.indexOf('dark');
    const applied = await bridge(app, mockState, 'apply', {
      path: FILE,
      token: read.payload.token,
      changes: [{ from: at, to: at + 4, insert: '漆黑如墨' }],
    });
    expect(applied).toEqual({ ok: true, payload: { saved: true } });
    const edited = original.replace('dark', '漆黑如墨');
    expect(await editorText(app)).toBe(edited);
    await expect.poll(async () => (await mockState.getWrittenFiles())[FILE]).toBe(edited);

    // A stale token (the doc changed since) is refused, nothing applied.
    const stale = await bridge(app, mockState, 'apply', {
      path: FILE,
      token: read.payload.token,
      changes: [{ from: 0, to: 1, insert: 'x' }],
    });
    expect(stale.ok).toBe(false);
    expect(stale.payload.code).toBe('stale');
    expect(await editorText(app)).toBe(edited);

    // The author can undo the agent's edit like their own typing.
    await app.locator('.cm-content').click();
    const metaKey = await app.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.userAgent));
    await app.keyboard.press(metaKey ? 'Meta+z' : 'Control+z');
    await expect.poll(() => editorText(app)).toBe(original);
  });

  test('agent words are not counted as the author’s writing', async ({ app, mockState, appKeys }) => {
    await openChapter(app);
    const read = await bridge(app, mockState, 'read', { path: FILE });
    await bridge(app, mockState, 'apply', {
      path: FILE,
      token: read.payload.token,
      changes: [{ from: 0, to: 0, insert: '风雪夜归人。' }],
    });
    // The author then writes one word and saves.
    await app.locator('.cm-content').click();
    await app.keyboard.press('End');
    await app.keyboard.type(' hello');
    const metaKey = await app.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.userAgent));
    await appKeys.press('s', { metaKey, ctrlKey: !metaKey });
    await expect.poll(async () => {
      const calls = await mockState.getInvokeCalls();
      return calls.filter((c: any) => c.command === 'record_writing_stats').map((c: any) => c.args.wordDelta);
    }).toEqual([1]);
  });

  test('edits are refused while the author composes with an IME', async ({ app, mockState }) => {
    await openChapter(app);
    const read = await bridge(app, mockState, 'read', { path: FILE });
    await app.evaluate(() => {
      const view = (window as any).__test_api__.getActiveEditor().view;
      view.contentDOM.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    const busy = await bridge(app, mockState, 'apply', {
      path: FILE,
      token: read.payload.token,
      changes: [{ from: 0, to: 0, insert: 'x' }],
    });
    expect(busy.ok).toBe(false);
    expect(busy.payload.code).toBe('editor_busy');
    expect((await editorText(app))!.startsWith('x')).toBe(false);
  });

  test('settings toggle and status-bar indicator', async ({ app, mockState }) => {
    await openRecentProject(app);
    await expect(app.getByTestId('status-agent-connected')).toHaveCount(0);
    await mockState.emitEvent('agent-bridge-status', {
      available: true,
      enabled: true,
      listening: true,
      clients: ['claude-code'],
      error: null,
    });
    const indicator = app.getByTestId('status-agent-connected');
    await expect(indicator).toHaveText('Agent: claude-code');
    await indicator.click();
    await expect(indicator).toHaveCount(0);
    expect((await mockState.getInvokeCalls()).some((c: any) => c.command === 'disconnect_agent_bridge_clients')).toBe(true);

    // The backend reports the bridge off (the default); the author turns it on.
    await app.keyboard.press('Meta+,');
    const toggle = app.getByTestId('settings-agent-bridge-switch');
    await expect(toggle).toBeVisible();
    await toggle.click();
    await expect.poll(async () => (await mockState.getInvokeCalls())
      .filter((c: any) => c.command === 'set_agent_bridge_enabled')
      .map((c: any) => c.args.enabled)).toEqual([true]);
  });
});
