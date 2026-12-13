/**
 * Direct host-side helpers used by the native AI panels. These call the Rust
 * IPC commands and Tauri event listeners directly — no postMessage / iframe
 * indirection — so they can only be used from components rendered inside the
 * main app webview.
 */

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { commands } from '$lib/ipc/commands';
import { tabsStore, getEditorView } from '$lib/stores/tabs.svelte';

export type EditorSnapshot = {
  tabId: string;
  filePath: string | null;
  fullDoc: string;
  from: number;
  to: number;
  text: string;
};

export function getEditorSnapshot(): EditorSnapshot | null {
  const tab = tabsStore.activeTab;
  if (!tab) return null;
  const view = getEditorView(tab.id);
  const fullDoc = view?.state.doc.toString() ?? tab.content ?? '';
  const sel = view?.state.selection.main;
  const from = sel?.from ?? tab.cursorPosition ?? 0;
  const to = sel?.to ?? from;
  return {
    tabId: tab.id,
    filePath: tab.filePath,
    fullDoc,
    from,
    to,
    text: fullDoc.slice(from, to),
  };
}

export function replaceEditorRange(from: number, to: number, text: string) {
  const tab = tabsStore.activeTab;
  if (!tab) return;
  const view = getEditorView(tab.id);
  if (!view) return;
  view.dispatch({ changes: { from, to, insert: text } });
  tabsStore.updateContent(tab.id, view.state.doc.toString());
}

/**
 * Apply multiple non-overlapping edits in a single CodeMirror transaction so
 * "Accept all" can be undone with one Cmd/Ctrl+Z.
 */
export function replaceEditorRanges(
  edits: ReadonlyArray<{ from: number; to: number; insert: string }>,
): boolean {
  const tab = tabsStore.activeTab;
  if (!tab || edits.length === 0) return false;
  const view = getEditorView(tab.id);
  if (!view) return false;
  const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  const valid: Array<{ from: number; to: number; insert: string }> = [];
  let cursor = -1;
  for (const edit of sorted) {
    if (edit.from < cursor || edit.from < 0 || edit.to < edit.from) continue;
    valid.push(edit);
    cursor = edit.to;
  }
  if (valid.length === 0) return false;
  view.dispatch({ changes: valid, scrollIntoView: true });
  tabsStore.updateContent(tab.id, view.state.doc.toString());
  return true;
}

/**
 * Insert or replace the current selection in the active CodeMirror editor.
 */
export function insertIntoActiveEditor(text: string): boolean {
  const tab = tabsStore.activeTab;
  if (!tab) return false;
  const view = getEditorView(tab.id);
  if (!view) return false;
  const sel = view.state.selection.main;
  const from = sel?.from ?? 0;
  const to = sel?.to ?? from;
  const nextAnchor = from + text.length;
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: nextAnchor },
    scrollIntoView: true,
  });
  tabsStore.updateContent(tab.id, view.state.doc.toString());
  view.focus?.();
  return true;
}

export type AiStreamEvent =
  | { kind: 'chunk'; data: string }
  | { kind: 'done' }
  | { kind: 'error'; message: string; status?: number };

type Subscription = {
  queue: AiStreamEvent[];
  wake: (() => void) | null;
  unlisten: UnlistenFn;
};
const preparedStreams = new Map<string, Subscription>();
const preparedTimers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * A started stream not consumed by `aiStream()` (or cancelled) within this
 * window is released, so a caller that bails out between the two calls does
 * not leak the listener, its queued events, or the backend request.
 */
export const PREPARED_STREAM_TTL_MS = 60_000;

/** Take a prepared stream out of the table, stopping its expiry timer. */
function takePrepared(streamId: string): Subscription | undefined {
  const prepared = preparedStreams.get(streamId);
  preparedStreams.delete(streamId);
  const timer = preparedTimers.get(streamId);
  if (timer !== undefined) clearTimeout(timer);
  preparedTimers.delete(streamId);
  return prepared;
}

async function subscribe(streamId: string): Promise<Subscription> {
  const subscription: Subscription = { queue: [], wake: null, unlisten: () => {} };
  const unlisten = await listen<AiStreamEvent>(`ai-stream://${streamId}`, (event) => {
    subscription.queue.push(event.payload);
    subscription.wake?.();
    subscription.wake = null;
  });
  let listening = true;
  subscription.unlisten = () => { if (listening) { listening = false; unlisten(); } };
  return subscription;
}

export async function startAiStream(req: {
  url: string;
  headers: [string, string][];
  body: string;
  sse: boolean;
}): Promise<string> {
  const streamId = crypto.randomUUID();
  const subscription = await subscribe(streamId);
  preparedStreams.set(streamId, subscription);
  try {
    await invoke<string>('ai_fetch_stream_start_ready', { streamId, req });
  } catch (error) {
    takePrepared(streamId);
    subscription.unlisten();
    throw error;
  }
  // Consumed or cancelled already (e.g. a Stop during the invoke): no timer.
  if (preparedStreams.get(streamId) === subscription) {
    preparedTimers.set(streamId, setTimeout(() => {
      if (preparedStreams.get(streamId) === subscription) void cancelAiStream(streamId).catch(() => {});
    }, PREPARED_STREAM_TTL_MS));
  }
  return streamId;
}

export async function cancelAiStream(streamId: string): Promise<void> {
  const prepared = takePrepared(streamId);
  if (prepared) {
    prepared.queue.push({ kind: 'error', message: 'cancelled' });
    prepared.wake?.();
    prepared.unlisten();
  }
  const result = await commands.aiFetchStreamCancel(streamId);
  if (result.status === 'error') throw new Error(result.error);
}

/**
 * Async iterator over a started AI stream. Subscribes to the per-stream Tauri
 * event channel and yields each `{kind, ...}` event the Rust bridge emits.
 * Ends after `done` or `error`, or as soon as `signal` aborts — the caller can
 * stop consuming even when the bridge never reports back (e.g. the WebView
 * was suspended). Cleans up the listener on completion.
 */
export async function* aiStream(streamId: string, signal?: AbortSignal): AsyncGenerator<AiStreamEvent> {
  const subscription = takePrepared(streamId) ?? await subscribe(streamId);
  const { queue } = subscription;
  let done = false;

  const onAbort = () => {
    subscription.wake?.();
    subscription.wake = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (!done && !signal?.aborted) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          subscription.wake = resolve;
        });
      }
      const ev = queue.shift();
      if (!ev || signal?.aborted) continue;
      yield ev;
      if (ev.kind === 'done' || ev.kind === 'error') {
        done = true;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    subscription.unlisten();
    if (!done) await cancelAiStream(streamId).catch(() => {});
  }
}
