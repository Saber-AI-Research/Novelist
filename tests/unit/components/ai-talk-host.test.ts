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
      if (spec.changes) {
        const { from: f, to: t, insert } = spec.changes;
        const next = doc.slice(0, f) + insert + doc.slice(t);
        view.state.doc.toString = () => next;
      }
    }),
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

  it('no-ops when there is no active tab', () => {
    replaceEditorRange(0, 0, 'x');
    expect(tabsState.updateContent).not.toHaveBeenCalled();
  });

  it('no-ops when the active tab has no editor view yet', () => {
    tabsState.activeTab = { id: 't3', filePath: null, content: '', cursorPosition: 0 };
    replaceEditorRange(0, 0, 'x');
    expect(tabsState.updateContent).not.toHaveBeenCalled();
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
  it('yields payloads in order and stops after `done`', async () => {
    let captured: ((e: { payload: unknown }) => void) | null = null;
    const unlisten = vi.fn();
    listen.mockImplementation(async (_ch: string, cb: any) => { captured = cb; return unlisten; });

    const iter = aiStream('s1');
    const collected: unknown[] = [];

    // Emit two chunks then done.
    const pump = (async () => {
      for await (const ev of iter) {
        collected.push(ev);
      }
    })();

    // Wait for the listen() subscription to be installed.
    await new Promise((r) => setTimeout(r, 0));
    captured!({ payload: { kind: 'chunk', data: 'Hello' } });
    captured!({ payload: { kind: 'chunk', data: 'World' } });
    captured!({ payload: { kind: 'done' } });

    await pump;

    expect(listen).toHaveBeenCalledWith('ai-stream://s1', expect.any(Function));
    expect(collected).toEqual([
      { kind: 'chunk', data: 'Hello' },
      { kind: 'chunk', data: 'World' },
      { kind: 'done' },
    ]);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('stops after `error` too', async () => {
    let captured: ((e: { payload: unknown }) => void) | null = null;
    const unlisten = vi.fn();
    listen.mockImplementation(async (_ch: string, cb: any) => { captured = cb; return unlisten; });

    const iter = aiStream('s2');
    const collected: unknown[] = [];
    const pump = (async () => {
      for await (const ev of iter) collected.push(ev);
    })();

    await new Promise((r) => setTimeout(r, 0));
    captured!({ payload: { kind: 'error', message: 'boom' } });
    await pump;

    expect(collected).toEqual([{ kind: 'error', message: 'boom' }]);
    expect(unlisten).toHaveBeenCalled();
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
