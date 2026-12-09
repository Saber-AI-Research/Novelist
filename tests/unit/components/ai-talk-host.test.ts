import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * [contract] ai-talk/host — bridge wrappers for IPC and Tauri event streams
 * used by the AI Talk panel. Pure functions (no reactive state), straight
 * glue around `commands` and `listen`.
 */

const { invoke, aiFetchStreamCancel, listen, tabsState, editorViewMap } = vi.hoisted(() => {
  const editorViewMap = new Map<string, any>();
  return {
    invoke: vi.fn(),
    aiFetchStreamCancel: vi.fn(),
    listen: vi.fn(),
    tabsState: {
      activeTab: null as null | { id: string; filePath: string | null; content: string; cursorPosition: number },
      updateContent: vi.fn(),
    },
    editorViewMap,
  };
});

vi.mock('$lib/ipc/commands', () => ({
  commands: { aiFetchStreamCancel },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

vi.mock('@tauri-apps/api/event', () => ({ listen }));

vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: {
    get activeTab() { return tabsState.activeTab; },
    updateContent: tabsState.updateContent,
  },
  getEditorView: (id: string) => editorViewMap.get(id) ?? null,
}));

import {
  getEditorSnapshot,
  replaceEditorRange,
  replaceEditorRanges,
  insertIntoActiveEditor,
  startAiStream,
  cancelAiStream,
  aiStream,
  PREPARED_STREAM_TTL_MS,
} from '$lib/components/ai-talk/host';

beforeEach(() => {
  invoke.mockReset();
  aiFetchStreamCancel.mockReset();
  listen.mockReset().mockResolvedValue(() => {});
  tabsState.activeTab = null;
  tabsState.updateContent.mockClear();
  editorViewMap.clear();
});

function fakeView(doc: string, from = 0, to = 0) {
  const view = {
    state: {
      doc: { toString: () => doc },
      selection: { main: { from, to } },
    },
    dispatch: vi.fn((spec: any) => {
      if (Array.isArray(spec.changes)) {
        let next = doc;
        for (const c of [...spec.changes].sort((a, b) => b.from - a.from)) {
          next = next.slice(0, c.from) + c.insert + next.slice(c.to);
        }
        doc = next;
        view.state.doc.toString = () => next;
      } else if (spec.changes) {
        const { from: f, to: t, insert } = spec.changes;
        const next = doc.slice(0, f) + insert + doc.slice(t);
        doc = next;
        view.state.doc.toString = () => next;
      }
    }),
    focus: vi.fn(),
  };
  return view;
}

describe('[contract] getEditorSnapshot', () => {
  it('returns null when there is no active tab', () => {
    expect(getEditorSnapshot()).toBeNull();
  });

  it('reads from the live editor view when one exists', () => {
    tabsState.activeTab = { id: 't1', filePath: '/p', content: 'stale', cursorPosition: 0 };
    editorViewMap.set('t1', fakeView('hello world', 6, 11));
    const snap = getEditorSnapshot()!;
    expect(snap.fullDoc).toBe('hello world');
    expect(snap.from).toBe(6);
    expect(snap.to).toBe(11);
    expect(snap.text).toBe('world');
    expect(snap.filePath).toBe('/p');
    expect(snap.tabId).toBe('t1');
  });

  it('falls back to tab content and cursor when no editor view is attached', () => {
    tabsState.activeTab = { id: 't2', filePath: null, content: 'cached', cursorPosition: 3 };
    const snap = getEditorSnapshot()!;
    expect(snap.fullDoc).toBe('cached');
    expect(snap.from).toBe(3);
    expect(snap.to).toBe(3);
    expect(snap.text).toBe('');
  });
});

describe('[contract] replaceEditorRange', () => {
  it('dispatches a CM6 change and broadcasts the new content to the tab store', () => {
    tabsState.activeTab = { id: 't1', filePath: '/p', content: 'hello world', cursorPosition: 0 };
    const view = fakeView('hello world');
    editorViewMap.set('t1', view);
    replaceEditorRange(6, 11, 'svelte');
    expect(view.dispatch).toHaveBeenCalledWith({ changes: { from: 6, to: 11, insert: 'svelte' } });
    expect(tabsState.updateContent).toHaveBeenCalledWith('t1', 'hello svelte');
  });

  it('no-ops without an active tab or when the active tab has no editor view yet', () => {
    replaceEditorRange(0, 0, 'x');
    expect.soft(tabsState.updateContent, 'no active tab').not.toHaveBeenCalled();

    tabsState.activeTab = { id: 't3', filePath: null, content: '', cursorPosition: 0 };
    replaceEditorRange(0, 0, 'x');
    expect.soft(tabsState.updateContent, 'no editor view').not.toHaveBeenCalled();
  });
});

describe('[contract] replaceEditorRanges & insertIntoActiveEditor', () => {
  it('dispatches sorted non-overlapping batch edits in a single transaction', () => {
    tabsState.activeTab = { id: 't1', filePath: '/p', content: 'alpha beta gamma', cursorPosition: 0 };
    const view = fakeView('alpha beta gamma');
    editorViewMap.set('t1', view);

    const applied = replaceEditorRanges([
      { from: 11, to: 16, insert: 'GAMMA' },
      { from: 0, to: 5, insert: 'ALPHA' },
      { from: 3, to: 8, insert: 'OVERLAP' },
    ]);

    expect(applied).toBe(true);
    expect(view.dispatch).toHaveBeenCalledTimes(1);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: [
        { from: 0, to: 5, insert: 'ALPHA' },
        { from: 11, to: 16, insert: 'GAMMA' },
      ],
      scrollIntoView: true,
    });
    expect(tabsState.updateContent).toHaveBeenCalledWith('t1', 'ALPHA beta GAMMA');
  });

  it('inserts text at the active cursor or selection and focuses the editor', () => {
    tabsState.activeTab = { id: 't1', filePath: '/p', content: '第一段\n', cursorPosition: 4 };
    const view = fakeView('第一段\n', 4, 4);
    editorViewMap.set('t1', view);

    expect(insertIntoActiveEditor('第二段')).toBe(true);
    expect(view.dispatch).toHaveBeenCalledWith({
      changes: { from: 4, to: 4, insert: '第二段' },
      selection: { anchor: 7 },
      scrollIntoView: true,
    });
    expect(tabsState.updateContent).toHaveBeenCalledWith('t1', '第一段\n第二段');
    expect(view.focus).toHaveBeenCalledOnce();
  });
});

describe('[contract] startAiStream / cancelAiStream', () => {
  it('subscribes before starting the native request and uses that channel id', async () => {
    invoke.mockResolvedValue(null);
    const id = await startAiStream({ url: 'https://x', headers: [], body: '{}', sse: true });
    expect(invoke).toHaveBeenCalledWith('ai_fetch_stream_start_ready', { streamId: id, req: { url: 'https://x', headers: [], body: '{}', sse: true } });
    expect(listen.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[0]);
    await cancelAiStream(id).catch(() => {});
  });

  it('startAiStream throws on error', async () => {
    const unlisten = vi.fn();
    listen.mockResolvedValue(unlisten);
    invoke.mockRejectedValue(new Error('timeout'));
    await expect(startAiStream({ url: '', headers: [], body: '', sse: false })).rejects.toThrow('timeout');
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('retains chunks and completion emitted before start returns', async () => {
    let emit: (event: { payload: unknown }) => void = () => {};
    const unlisten = vi.fn();
    listen.mockImplementation(async (_channel, callback) => { emit = callback; return unlisten; });
    invoke.mockImplementation(async () => {
      emit({ payload: { kind: 'chunk', data: 'immediate response' } });
      emit({ payload: { kind: 'done' } });
    });
    const id = await startAiStream({ url: 'https://x', headers: [], body: '{}', sse: true });
    const events = [];
    for await (const event of aiStream(id)) events.push(event);
    expect(events).toEqual([{ kind: 'chunk', data: 'immediate response' }, { kind: 'done' }]);
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it('releases a started stream nobody consumes after the TTL', async () => {
    vi.useFakeTimers();
    try {
      const unlisten = vi.fn();
      listen.mockResolvedValue(unlisten);
      invoke.mockResolvedValue(null);
      aiFetchStreamCancel.mockResolvedValue({ status: 'ok', data: null });
      const id = await startAiStream({ url: 'https://x', headers: [], body: '{}', sse: true });
      await vi.advanceTimersByTimeAsync(PREPARED_STREAM_TTL_MS - 1);
      expect(unlisten).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(unlisten).toHaveBeenCalledOnce();
      expect(aiFetchStreamCancel).toHaveBeenCalledWith(id);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a consumed stream is not released by the TTL', async () => {
    vi.useFakeTimers();
    try {
      let emit: (event: { payload: unknown }) => void = () => {};
      const unlisten = vi.fn();
      listen.mockImplementation(async (_channel, callback) => { emit = callback; return unlisten; });
      invoke.mockResolvedValue(null);
      const id = await startAiStream({ url: 'https://x', headers: [], body: '{}', sse: true });
      const it = aiStream(id);
      const first = it.next();
      await vi.advanceTimersByTimeAsync(PREPARED_STREAM_TTL_MS * 2);
      expect(unlisten).not.toHaveBeenCalled();
      expect(aiFetchStreamCancel).not.toHaveBeenCalled();
      emit({ payload: { kind: 'done' } });
      await expect(first).resolves.toEqual({ value: { kind: 'done' }, done: false });
      await it.return(undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelAiStream resolves on ok, throws on error', async () => {
    aiFetchStreamCancel.mockResolvedValue({ status: 'ok', data: null });
    await expect(cancelAiStream('s1')).resolves.toBeUndefined();
    aiFetchStreamCancel.mockResolvedValue({ status: 'error', error: 'no such stream' });
    await expect(cancelAiStream('s1')).rejects.toThrow('no such stream');
  });
});

describe('[contract] aiStream async generator', () => {
  it('yields payloads in order and stops after a terminal `done` or `error`', async () => {
    for (const [streamId, events] of [
      // two chunks then done
      ['s1', [{ kind: 'chunk', data: 'Hello' }, { kind: 'chunk', data: 'World' }, { kind: 'done' }]],
      ['s2', [{ kind: 'error', message: 'boom' }]],
    ] as const) {
      let captured: ((e: { payload: unknown }) => void) | null = null;
      const unlisten = vi.fn();
      listen.mockReset().mockImplementation(async (_ch: string, cb: any) => { captured = cb; return unlisten; });

      const iter = aiStream(streamId);
      const collected: unknown[] = [];
      const pump = (async () => {
        for await (const ev of iter) collected.push(ev);
      })();

      // Wait for the listen() subscription to be installed.
      await new Promise((r) => setTimeout(r, 0));
      for (const payload of events) captured!({ payload });
      await pump;

      expect.soft(listen, streamId).toHaveBeenCalledWith(`ai-stream://${streamId}`, expect.any(Function));
      expect.soft(collected, streamId).toEqual(events);
      expect.soft(unlisten, streamId).toHaveBeenCalledTimes(1);
    }
  });

  it('ends on abort without a terminal event and releases the listener', async () => {
    let captured: ((e: { payload: unknown }) => void) | null = null;
    const unlisten = vi.fn();
    listen.mockImplementation(async (_ch: string, cb: (e: { payload: unknown }) => void) => { captured = cb; return unlisten; });

    const abort = new AbortController();
    const iter = aiStream('s3', abort.signal);
    const collected: unknown[] = [];
    const pump = (async () => {
      for await (const ev of iter) collected.push(ev);
    })();

    await new Promise((r) => setTimeout(r, 0));
    captured!({ payload: { kind: 'chunk', data: 'partial' } });
    await new Promise((r) => setTimeout(r, 0));
    abort.abort();
    await pump;
    // A late event after the abort is never yielded.
    captured!({ payload: { kind: 'chunk', data: 'late' } });

    expect(collected).toEqual([{ kind: 'chunk', data: 'partial' }]);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});
