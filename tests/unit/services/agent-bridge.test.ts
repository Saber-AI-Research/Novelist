import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorState, Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { history, undo } from '@codemirror/commands';

/**
 * [contract] Webview side of the agent live bridge (MCP phase 2): editor
 * state, token-guarded edits as one undoable transaction, save through the
 * tabs store, and refusals the MCP process maps to tool errors.
 */

const { writeFileIfUnchanged, registerWriteIgnore, writeFile, agentBridgeRespond } = vi.hoisted(() => ({
  writeFileIfUnchanged: vi.fn(),
  registerWriteIgnore: vi.fn(),
  writeFile: vi.fn(),
  agentBridgeRespond: vi.fn(),
}));

vi.mock('$lib/ipc/commands', () => ({
  commands: {
    writeFileIfUnchanged,
    registerWriteIgnore,
    writeFile,
    agentBridgeRespond,
    unregisterOpenFile: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
  },
}));
vi.mock('$lib/i18n', () => ({ t: (key: string) => key }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ label: 'main' }) }));

import {
  AGENT_USER_EVENT,
  handleAgentBridgeRequest,
  resetAgentBridgeTokens,
  respondToAgentBridgeRequest,
} from '$lib/services/agent-bridge';
import { agentEditAnnotation } from '$lib/editor/annotations';
import {
  registerEditorView,
  saveEditorState,
  tabsStore,
  unregisterEditorView,
} from '$lib/stores/tabs.svelte';

const views: Array<{ tabId: string; view: EditorView }> = [];
const transactions: Transaction[] = [];

function mountView(tabId: string, doc: string): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [history(), EditorView.updateListener.of((u) => transactions.push(...u.transactions))],
    }),
    parent,
  });
  registerEditorView(tabId, view);
  views.push({ tabId, view });
  return view;
}

function open(path: string, text: string, withView = true) {
  tabsStore.openTab(path, text);
  const tab = tabsStore.activeTab!;
  const view = withView ? mountView(tab.id, text) : null;
  return { tab, view };
}

async function refusal(method: string, params: unknown): Promise<string> {
  try {
    await handleAgentBridgeRequest(method, params);
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error(`${method} unexpectedly succeeded`);
}

beforeEach(() => {
  writeFileIfUnchanged.mockResolvedValue({ status: 'ok', data: true });
  registerWriteIgnore.mockResolvedValue({ status: 'ok', data: null });
  writeFile.mockResolvedValue({ status: 'ok', data: null });
  agentBridgeRespond.mockResolvedValue({ status: 'ok', data: null });
});

afterEach(() => {
  for (const { tabId, view } of views) {
    unregisterEditorView(tabId);
    view.destroy();
  }
  views.length = 0;
  transactions.length = 0;
  tabsStore.closeAll();
  resetAgentBridgeTokens();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('[contract] agent bridge state', () => {
  it('lists open tabs, marks non-CodeMirror files and reports the selection', async () => {
    open('/p/板.kanban', '{"columns":[]}', false);
    const { view } = open('/p/第一章.md', '他推开门，雪落在肩上。');
    view!.dispatch({ selection: { anchor: 5, head: 7 } });
    const state = (await handleAgentBridgeRequest('state', {})) as any;
    expect(state.active_path).toBe('/p/第一章.md');
    expect(state.selection).toEqual({ text: '雪落', from_line: 1, to_line: 1 });
    expect(state.cursor).toEqual({ line: 1, column: 8 });
    const byPath = Object.fromEntries(state.tabs.map((t: any) => [t.path, t]));
    expect(byPath['/p/板.kanban'].editable).toBe(false);
    expect(byPath['/p/第一章.md']).toMatchObject({ editable: true, active: true, dirty: false, conflict: false });
  });
});

describe('[contract] agent bridge edits', () => {
  it('applies one undoable, annotated transaction and saves', async () => {
    const { view } = open('/p/a.md', '第一章𠀀写作');
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    expect(read).toMatchObject({ text: '第一章𠀀写作', dirty: false });

    await handleAgentBridgeRequest('apply', {
      path: '/p/a.md',
      token: read.token,
      changes: [{ from: 5, to: 5, insert: '改' }],
    });
    expect(view!.state.doc.toString()).toBe('第一章𠀀改写作');
    const tr = transactions.find((t) => t.docChanged)!;
    expect(tr.annotation(agentEditAnnotation)).toBe(true);
    expect(tr.isUserEvent(AGENT_USER_EVENT)).toBe(true);
    expect(writeFileIfUnchanged).toHaveBeenCalledWith('/p/a.md', '第一章𠀀改写作', '第一章𠀀写作');
    expect(tabsStore.activeTab!.isDirty).toBe(false);

    undo(view!);
    expect(view!.state.doc.toString()).toBe('第一章𠀀写作');
  });

  it('refuses a stale token after the author typed', async () => {
    const { view } = open('/p/a.md', 'abc');
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    view!.dispatch({ changes: { from: 3, insert: 'd' } });
    expect(
      await refusal('apply', { path: '/p/a.md', token: read.token, changes: [{ from: 0, to: 1, insert: 'x' }] }),
    ).toBe('stale');
    expect(view!.state.doc.toString()).toBe('abcd');
    expect(writeFileIfUnchanged).not.toHaveBeenCalled();
  });

  it('refuses conflicted tabs, overlapping changes and unknown files', async () => {
    const { tab } = open('/p/a.md', 'abc');
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    expect(
      await refusal('apply', {
        path: '/p/a.md',
        token: read.token,
        changes: [{ from: 0, to: 2, insert: 'x' }, { from: 1, to: 3, insert: 'y' }],
      }),
    ).toBe('invalid_request');
    tab.externalConflict = true;
    expect(
      await refusal('apply', { path: '/p/a.md', token: read.token, changes: [{ from: 0, to: 1, insert: 'x' }] }),
    ).toBe('unresolved_conflict');
    expect(await refusal('read', { path: '/p/missing.md' })).toBe('not_open');
    open('/p/b.kanban', '{}', false);
    expect(await refusal('read', { path: '/p/b.kanban' })).toBe('not_editable');
  });

  it('edits a background tab through its parked editor state', async () => {
    const { tab } = open('/p/bg.md', 'one two', false);
    saveEditorState(tab.id, EditorState.create({ doc: 'one two', extensions: [history()] }));
    const read = (await handleAgentBridgeRequest('read', { path: '/p/bg.md' })) as any;
    await handleAgentBridgeRequest('apply', {
      path: '/p/bg.md',
      token: read.token,
      changes: [{ from: 4, to: 7, insert: '三' }],
    });
    expect(tabsStore.findTab(tab.id)!.content).toBe('one 三');
    expect(writeFileIfUnchanged).toHaveBeenCalledWith('/p/bg.md', 'one 三', 'one two');
  });

  it('replaces the selection only when it is still what the agent saw', async () => {
    const { view } = open('/p/a.md', '他推开门，雪落在肩上。');
    view!.dispatch({ selection: { anchor: 5, head: 6 } });
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    expect(
      await refusal('selection_edit', { path: '/p/a.md', token: read.token, mode: 'replace', text: '雨', expected: '风' }),
    ).toBe('selection_mismatch');
    const result = await handleAgentBridgeRequest('selection_edit', {
      path: '/p/a.md',
      token: read.token,
      mode: 'replace',
      text: '雨',
      expected: '雪',
    });
    expect(result).toEqual({ replaced: '雪' });
    expect(view!.state.doc.toString()).toBe('他推开门，雨落在肩上。');
    expect(view!.state.selection.main).toMatchObject({ from: 5, to: 6 });

    const again = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    view!.dispatch({ selection: { anchor: 6 } });
    expect(
      await refusal('selection_edit', { path: '/p/a.md', token: again.token, mode: 'replace', text: 'x' }),
    ).toBe('no_selection');
    await handleAgentBridgeRequest('selection_edit', { path: '/p/a.md', token: again.token, mode: 'insert', text: '细' });
    expect(view!.state.doc.toString()).toBe('他推开门，雨细落在肩上。');
  });

  it('refuses an edit that arrives after its deadline without touching the text', async () => {
    const { view } = open('/p/a.md', 'abc');
    view!.dispatch({ selection: { anchor: 1 } });
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    const late = Date.now() - 1;
    expect(
      await refusal('apply', { path: '/p/a.md', token: read.token, changes: [{ from: 0, to: 1, insert: 'x' }], deadline_ms: late }),
    ).toBe('app_busy');
    expect(
      await refusal('selection_edit', { path: '/p/a.md', token: read.token, mode: 'insert', text: 'x', deadline_ms: late }),
    ).toBe('app_busy');
    expect(view!.state.doc.toString()).toBe('abc');
    expect(writeFileIfUnchanged).not.toHaveBeenCalled();

    await handleAgentBridgeRequest('apply', {
      path: '/p/a.md',
      token: read.token,
      changes: [{ from: 0, to: 1, insert: 'x' }],
      deadline_ms: Date.now() + 60_000,
    });
    expect(view!.state.doc.toString()).toBe('xbc');
  });

  it('reports a failed save after an edit as not_saved and keeps the undoable change', async () => {
    const { tab, view } = open('/p/a.md', 'abc');
    const read = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    writeFileIfUnchanged.mockResolvedValue({ status: 'error', error: 'disk full' });
    expect(
      await refusal('apply', { path: '/p/a.md', token: read.token, changes: [{ from: 0, to: 1, insert: 'x' }] }),
    ).toBe('not_saved');
    expect(view!.state.doc.toString()).toBe('xbc');
    expect(tabsStore.findTab(tab.id)!.isDirty).toBe(true);
    undo(view!);
    expect(view!.state.doc.toString()).toBe('abc');

    view!.dispatch({ selection: { anchor: 1 } });
    const again = (await handleAgentBridgeRequest('read', { path: '/p/a.md' })) as any;
    expect(
      await refusal('selection_edit', { path: '/p/a.md', token: again.token, mode: 'insert', text: '细' }),
    ).toBe('not_saved');
    expect(view!.state.doc.toString()).toBe('a细bc');
  });

  it('saves unsaved author text on request', async () => {
    const { tab, view } = open('/p/a.md', 'abc');
    view!.dispatch({ changes: { from: 3, insert: 'd' } });
    tabsStore.markDirty(tab.id);
    await handleAgentBridgeRequest('save', { path: '/p/a.md' });
    expect(writeFileIfUnchanged).toHaveBeenCalledWith('/p/a.md', 'abcd', 'abc');
    expect(tabsStore.findTab(tab.id)!.isDirty).toBe(false);
  });
});

describe('[contract] agent bridge replies', () => {
  it('answers through agent_bridge_respond and ignores other windows', async () => {
    open('/p/a.md', 'abc');
    await respondToAgentBridgeRequest({ request_id: 1, target_label: 'main', method: 'read', params: '{"path":"/p/x.md"}' });
    expect(agentBridgeRespond).toHaveBeenCalledWith(1, false, expect.stringContaining('"code":"not_open"'));

    await respondToAgentBridgeRequest({ request_id: 2, target_label: 'main', method: 'state', params: '{}' });
    const [, ok, payload] = agentBridgeRespond.mock.calls[1];
    expect(ok).toBe(true);
    expect(JSON.parse(payload).active_path).toBe('/p/a.md');

    await respondToAgentBridgeRequest({ request_id: 3, target_label: 'other', method: 'state', params: '{}' });
    expect(agentBridgeRespond).toHaveBeenCalledTimes(2);
  });
});
