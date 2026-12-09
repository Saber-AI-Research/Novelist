/**
 * Webview side of the agent live bridge (MCP phase 2).
 *
 * The Rust bridge (`core/src/services/agent_bridge.rs`) forwards requests
 * from `novelist mcp` to one window as `agent-bridge-request` events; this
 * module answers them through `agent_bridge_respond`. Scope and path checks
 * happen in the MCP process. Here we only touch tabs already open in this
 * window, and every agent edit is one CodeMirror transaction (Cmd+Z undoes
 * it) that the app then saves itself.
 *
 * Concurrency: `read` hands out a token bound to the exact document object
 * (CodeMirror `Text` is immutable, so identity changes on any edit). `apply`
 * and `selection_edit` refuse with `stale` when the author typed meanwhile.
 *
 * Edits carry a `deadline_ms`: one that arrives after it is refused untouched,
 * because Rust has stopped waiting for it. Once an edit is in the editor, a
 * failed save is reported as `not_saved` (the change stays, undoable), never
 * as if nothing happened.
 */

import { Transaction, type ChangeSpec, type EditorState, type Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { commands, type AgentBridgeRequest } from '$lib/ipc/commands';
import { agentEditAnnotation } from '$lib/editor/annotations';
import { isImeComposing } from '$lib/editor/ime-guard';
import { FILE_SIZE_READONLY } from '$lib/editor/size-tiers';
import { extensionStore } from '$lib/stores/extensions.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import {
  getEditorView,
  getSavedEditorState,
  saveEditorState,
  tabsStore,
  type TabState,
} from '$lib/stores/tabs.svelte';

export const AGENT_USER_EVENT = 'input.agent';
const MAX_SELECTION_CHARS = 20_001;
const MAX_TOKENS = 64;

export class BridgeError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type DocRef = Text | string;
const tokens = new Map<string, { tabId: string; ref: DocRef }>();
let tokenCounter = 0;

function issueToken(tabId: string, ref: DocRef): string {
  const token = `${Date.now().toString(36)}-${(++tokenCounter).toString(36)}`;
  tokens.set(token, { tabId, ref });
  while (tokens.size > MAX_TOKENS) {
    const oldest = tokens.keys().next().value;
    if (oldest === undefined) break;
    tokens.delete(oldest);
  }
  return token;
}

/** Test seam. */
export function resetAgentBridgeTokens() {
  tokens.clear();
  tokenCounter = 0;
}

/** The document as it is now: the live view, a parked state, or the text. */
function currentRef(tab: TabState): { ref: DocRef; view: EditorView | null; saved: EditorState | null } {
  const view = getEditorView(tab.id) ?? null;
  if (view) return { ref: view.state.doc, view, saved: null };
  const saved = getSavedEditorState(tab.id) ?? null;
  if (saved) return { ref: saved.doc, view: null, saved };
  return { ref: tab.content, view: null, saved: null };
}

function refText(ref: DocRef): string {
  return typeof ref === 'string' ? ref : ref.toString();
}

/** CodeMirror text tab (not kanban, canvas or a plugin file editor). */
function isTextEditorFile(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('.kanban') || lower.endsWith('.canvas')) return false;
  const name = path.split(/[\\/]/).pop() ?? path;
  return !extensionStore.getFileHandler(name);
}

/** Mirrors Editor.svelte: files from 3.5 MB open read-only. */
function isReadOnlyTier(tab: TabState, view: EditorView | null): boolean {
  if (view?.state.readOnly) return true;
  const size = projectStore.files.find((f) => f.path === tab.filePath)?.size ?? tab.content.length;
  return size >= FILE_SIZE_READONLY;
}

function tabsInWindow(): { tab: TabState; active: boolean }[] {
  const out: { tab: TabState; active: boolean }[] = [];
  for (const pane of tabsStore.panes) {
    for (const tab of pane.tabs) out.push({ tab, active: pane.activeTabId === tab.id });
  }
  return out;
}

/** The tab to act on for `path`: one with a live view first. */
function findTab(path: string): TabState {
  const matches = tabsStore.findAllByPath(path);
  const tab = matches.find((t) => getEditorView(t.id)) ?? matches[0];
  if (!tab) throw new BridgeError('not_open', `${path} is not open in this window`);
  return tab;
}

function requireEditable(tab: TabState, view: EditorView | null) {
  if (!isTextEditorFile(tab.filePath) || isReadOnlyTier(tab, view)) {
    throw new BridgeError('not_editable', `${tab.fileName} is not open in the text editor`);
  }
}

function requireFresh(tab: TabState, token: unknown): { ref: DocRef; view: EditorView | null; saved: EditorState | null } {
  const issued = typeof token === 'string' ? tokens.get(token) : undefined;
  const current = currentRef(tab);
  if (!issued || issued.tabId !== tab.id || issued.ref !== current.ref) {
    throw new BridgeError('stale', 'The document changed since the agent read it');
  }
  if (tab.externalConflict) {
    throw new BridgeError('unresolved_conflict', `${tab.fileName} has an unresolved external change`);
  }
  if (current.view && isImeComposing(current.view)) {
    throw new BridgeError('editor_busy', 'The author is composing text (IME)');
  }
  return current;
}

function lineCol(doc: Text, pos: number) {
  const line = doc.lineAt(pos);
  return { line: line.number, column: pos - line.from + 1 };
}

function windowState() {
  const activeTab = tabsStore.activeTab;
  const activeView = activeTab ? getEditorView(activeTab.id) ?? null : null;
  let cursor = null;
  let selection = null;
  if (activeView) {
    const { from, to, head } = activeView.state.selection.main;
    cursor = lineCol(activeView.state.doc, head);
    if (from !== to) {
      selection = {
        text: activeView.state.doc.sliceString(from, Math.min(to, from + MAX_SELECTION_CHARS)),
        from_line: lineCol(activeView.state.doc, from).line,
        to_line: lineCol(activeView.state.doc, to).line,
      };
    }
  }
  return {
    focused: typeof document !== 'undefined' && document.hasFocus(),
    project_dir: projectStore.dirPath,
    active_path: activeTab?.filePath ?? null,
    cursor,
    selection,
    tabs: tabsInWindow().map(({ tab, active }) => {
      const view = getEditorView(tab.id) ?? null;
      return {
        path: tab.filePath,
        dirty: tab.isDirty,
        conflict: !!tab.externalConflict,
        editable: isTextEditorFile(tab.filePath) && !isReadOnlyTier(tab, view),
        active: active && tab.id === activeTab?.id,
      };
    }),
  };
}

function read(params: { path: string }) {
  const tab = findTab(params.path);
  const { ref, view } = currentRef(tab);
  requireEditable(tab, view);
  return { text: refText(ref), token: issueToken(tab.id, ref), dirty: tab.isDirty };
}

async function save(tab: TabState) {
  const result = await tabsStore.saveTab(tab.id, { autoRename: false });
  switch (result.status) {
    case 'saved':
    case 'clean':
      return;
    case 'conflict':
      throw new BridgeError('unresolved_conflict', `${tab.fileName} has an unresolved external change`);
    case 'missing':
      throw new BridgeError('not_open', `${tab.fileName} no longer exists`);
    default:
      throw new BridgeError('save_failed', String(result.error));
  }
}

/** Refuse, before touching anything, an edit Rust no longer waits for. */
function requireInTime(deadline: unknown) {
  if (typeof deadline === 'number' && Date.now() > deadline) {
    throw new BridgeError('app_busy', 'The edit arrived too late; nothing was changed');
  }
}

/** Save after an agent edit; the edit itself is already in the editor. */
async function saveAfterEdit(tab: TabState) {
  try {
    await save(tab);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new BridgeError('not_saved', `The change is in the editor but was not saved: ${detail}`);
  }
}

function agentTransaction(changes: ChangeSpec) {
  return {
    changes,
    annotations: [agentEditAnnotation.of(true), Transaction.userEvent.of(AGENT_USER_EVENT)],
  };
}

/** Apply `changes` to a tab whether or not it has a live view. */
function applyToTab(tab: TabState, current: ReturnType<typeof currentRef>, changes: ChangeSpec) {
  if (current.view) {
    current.view.dispatch(agentTransaction(changes));
    tabsStore.syncFromView(tab.id);
    return;
  }
  if (current.saved) {
    const next = current.saved.update(agentTransaction(changes)).state;
    saveEditorState(tab.id, next);
    tabsStore.updateContent(tab.id, next.doc.toString());
    return;
  }
  // No editor state yet: the text is the source when the tab is shown.
  const list = Array.isArray(changes) ? changes : [changes];
  let text = tab.content;
  for (const change of [...(list as { from: number; to?: number; insert?: string }[])].sort((a, b) => b.from - a.from)) {
    text = text.slice(0, change.from) + (change.insert ?? '') + text.slice(change.to ?? change.from);
  }
  tabsStore.updateContent(tab.id, text);
}

type Change = { from: number; to: number; insert: string };

function validChanges(raw: unknown, length: number): Change[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new BridgeError('invalid_request', 'changes is empty');
  const changes = raw.map((c) => ({ from: Number(c?.from), to: Number(c?.to), insert: String(c?.insert ?? '') }));
  let end = 0;
  for (const c of changes) {
    if (!Number.isInteger(c.from) || !Number.isInteger(c.to) || c.from < end || c.to < c.from || c.to > length) {
      throw new BridgeError('invalid_request', 'changes are out of range or overlap');
    }
    end = c.to;
  }
  return changes;
}

async function apply(params: { path: string; token: string; changes: unknown; deadline_ms?: number }) {
  requireInTime(params.deadline_ms);
  const tab = findTab(params.path);
  const current = requireFresh(tab, params.token);
  requireEditable(tab, current.view);
  const changes = validChanges(params.changes, refText(current.ref).length);
  applyToTab(tab, current, changes);
  await saveAfterEdit(tab);
  return { saved: true };
}

async function selectionEdit(params: {
  path: string;
  token: string;
  mode: string;
  text: string;
  expected?: string | null;
  deadline_ms?: number;
}) {
  requireInTime(params.deadline_ms);
  const tab = findTab(params.path);
  const current = requireFresh(tab, params.token);
  requireEditable(tab, current.view);
  const view = current.view;
  if (!view) throw new BridgeError('not_editable', `${tab.fileName} is not the visible document`);
  const { from, to } = view.state.selection.main;
  const insertOnly = params.mode === 'insert';
  if (!insertOnly && from === to) throw new BridgeError('no_selection', 'Nothing is selected');
  const selected = view.state.doc.sliceString(from, to);
  if (params.expected != null && params.expected !== selected) {
    throw new BridgeError('selection_mismatch', 'The selection changed since the agent read it');
  }
  const start = insertOnly ? to : from;
  const text = String(params.text ?? '');
  view.dispatch({
    ...agentTransaction({ from: start, to, insert: text }),
    selection: { anchor: start, head: start + text.length },
  });
  tabsStore.syncFromView(tab.id);
  await saveAfterEdit(tab);
  return { replaced: insertOnly ? '' : selected };
}

/** Answer one bridge request. Throws `BridgeError` for refusals. */
export async function handleAgentBridgeRequest(method: string, params: any): Promise<unknown> {
  switch (method) {
    case 'state':
      return windowState();
    case 'read':
      return read(params);
    case 'save': {
      const tab = findTab(params.path);
      requireEditable(tab, getEditorView(tab.id) ?? null);
      await save(tab);
      return { saved: true };
    }
    case 'apply':
      return apply(params);
    case 'selection_edit':
      return selectionEdit(params);
    default:
      throw new BridgeError('invalid_request', `Unknown method ${method}`);
  }
}

/** Event handler: run the request and send the answer back to Rust. */
export async function respondToAgentBridgeRequest(request: AgentBridgeRequest): Promise<void> {
  if (request.target_label && request.target_label !== getCurrentWindow().label) return;
  let ok = true;
  let payload: unknown;
  try {
    payload = await handleAgentBridgeRequest(request.method, JSON.parse(request.params || '{}'));
  } catch (error) {
    ok = false;
    payload = error instanceof BridgeError
      ? { code: error.code, message: error.message }
      : { code: 'internal', message: String(error) };
  }
  await commands.agentBridgeRespond(request.request_id, ok, JSON.stringify(payload ?? null));
}
