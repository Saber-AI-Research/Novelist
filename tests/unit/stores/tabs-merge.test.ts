import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { undo, history } from '@codemirror/commands';

/**
 * [regression] A sync download arriving while a tab holds unsaved edits.
 * The disk change is merged into the live editor when the edits do not
 * overlap (the merge algorithm itself is tested in Rust), instead of
 * blocking the tab behind a "file changed externally" conflict.
 */

const { writeFile, writeFileIfUnchanged, readFile, mergeEditorText } = vi.hoisted(() => ({
  writeFile: vi.fn(),
  writeFileIfUnchanged: vi.fn(),
  readFile: vi.fn(),
  mergeEditorText: vi.fn(),
}));

vi.mock('$lib/ipc/commands', () => ({
  commands: {
    writeFile,
    writeFileIfUnchanged,
    readFile,
    registerWriteIgnore: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
    unregisterOpenFile: vi.fn().mockResolvedValue({ status: 'ok', data: null }),
  },
}));
vi.mock('$lib/services/editor-merge', () => ({ mergeEditorText }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: vi.fn() }));
vi.mock('$lib/i18n', () => ({ t: (key: string) => key }));

import { registerEditorView, tabsStore, unregisterEditorView } from '$lib/stores/tabs.svelte';

const BASE = '第一段\n\n第二段\n\n第三段\n';
const DISK = '第一段\n\n第二段\n\n第三段，手机上改过\n';
const views: Array<{ tabId: string; view: EditorView }> = [];

/** Edits that append the phone's words to paragraph three of `ours`. */
function phoneEdit(ours: string) {
  const at = ours.indexOf('第三段') + '第三段'.length;
  return [{ from: at, to: at, insert: '，手机上改过' }];
}

function openTyped(typed: string) {
  tabsStore.openTab('/p/北京.md', BASE);
  const tab = tabsStore.activeTab!;
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({ state: EditorState.create({ doc: BASE, extensions: [history()] }), parent });
  registerEditorView(tab.id, view);
  views.push({ tabId: tab.id, view });
  const at = BASE.indexOf('第一段') + '第一段'.length;
  view.dispatch({ changes: { from: at, insert: typed }, selection: EditorSelection.cursor(at + typed.length) });
  tabsStore.markDirty(tab.id);
  return { tab, view, caret: at + typed.length };
}

beforeEach(() => {
  writeFile.mockResolvedValue({ status: 'ok', data: null });
  writeFileIfUnchanged.mockResolvedValue({ status: 'ok', data: true });
  mergeEditorText.mockImplementation(async (_base: string, ours: string) => phoneEdit(ours));
});

afterEach(() => {
  for (const { tabId, view } of views) {
    unregisterEditorView(tabId);
    view.destroy();
  }
  views.length = 0;
  tabsStore.closeAll();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('[regression] mergeDiskContent', () => {
  it('applies the disk edits around the unsaved text, keeps the caret, and rebases the tab', async () => {
    const { tab, view, caret } = openTyped('：电脑上正在写');
    const merged = vi.fn();
    window.addEventListener('novelist-tab-merged', merged);
    try {
      expect(await tabsStore.mergeDiskContent('/p/北京.md', DISK)).toBe(true);
    } finally {
      window.removeEventListener('novelist-tab-merged', merged);
    }
    expect(mergeEditorText).toHaveBeenCalledWith(BASE, '第一段：电脑上正在写\n\n第二段\n\n第三段\n', DISK);
    expect(view.state.doc.toString()).toBe('第一段：电脑上正在写\n\n第二段\n\n第三段，手机上改过\n');
    expect(view.state.selection.main.head).toBe(caret);
    expect(tab.baseContent).toBe(DISK);
    expect(tab.isDirty).toBe(true);
    expect(tab.externalConflict).toBe(false);
    expect(merged).toHaveBeenCalledOnce();
    // Undo removes the user's own typing, not the other device's edit.
    undo(view);
    expect(view.state.doc.toString()).toBe(DISK);
  });

  it('leaves the editor untouched and reports false when the edits overlap', async () => {
    const { tab, view } = openTyped('：电脑');
    mergeEditorText.mockResolvedValueOnce(null);
    const before = view.state.doc.toString();
    expect(await tabsStore.mergeDiskContent('/p/北京.md', DISK)).toBe(false);
    expect(view.state.doc.toString()).toBe(before);
    expect(tab.baseContent).toBe(BASE);
  });

  it('recomputes the merge when the user typed during the merge round trip', async () => {
    const { view } = openTyped('：电脑');
    mergeEditorText.mockImplementationOnce(async (_base: string, ours: string) => {
      view.dispatch({ changes: { from: 0, insert: '序：' } });
      return phoneEdit(ours);
    });
    expect(await tabsStore.mergeDiskContent('/p/北京.md', DISK)).toBe(true);
    expect(mergeEditorText).toHaveBeenCalledTimes(2);
    expect(view.state.doc.toString()).toBe('序：第一段：电脑\n\n第二段\n\n第三段，手机上改过\n');
  });

  it('reloads clean tabs without merging', async () => {
    tabsStore.openTab('/p/北京.md', BASE);
    const tab = tabsStore.activeTab!;
    expect(await tabsStore.mergeDiskContent('/p/北京.md', DISK)).toBe(true);
    expect(mergeEditorText).not.toHaveBeenCalled();
    expect(tab.content).toBe(DISK);
    expect(tab.isDirty).toBe(false);
  });
});

describe('[regression] saving over a file a sync just changed', () => {
  it('merges the disk version and writes both edits instead of raising a conflict', async () => {
    const { tab } = openTyped('：电脑');
    writeFileIfUnchanged.mockResolvedValueOnce({ status: 'ok', data: false });
    readFile.mockResolvedValueOnce({ status: 'ok', data: DISK });
    const review = vi.fn();
    window.addEventListener('novelist-review-external-conflicts', review);
    try {
      expect((await tabsStore.saveTab(tab.id)).status).toBe('saved');
    } finally {
      window.removeEventListener('novelist-review-external-conflicts', review);
    }
    const combined = '第一段：电脑\n\n第二段\n\n第三段，手机上改过\n';
    expect(writeFileIfUnchanged).toHaveBeenLastCalledWith('/p/北京.md', combined, DISK);
    expect(review).not.toHaveBeenCalled();
    expect(tab.isDirty).toBe(false);
    expect(tab.baseContent).toBe(combined);
    expect(tab.externalConflict).toBe(false);
  });

  it('recreates a file deleted on disk instead of blocking the save', async () => {
    const { tab } = openTyped('：电脑');
    writeFileIfUnchanged.mockResolvedValueOnce({ status: 'ok', data: false });
    readFile.mockResolvedValueOnce({ status: 'error', error: 'File not found: /p/北京.md' });
    expect((await tabsStore.saveTab(tab.id)).status).toBe('saved');
    expect(writeFile).toHaveBeenCalledWith('/p/北京.md', '第一段：电脑\n\n第二段\n\n第三段\n');
    expect(tab.externalConflict).toBe(false);
    expect(tab.isDirty).toBe(false);
  });

  it('still blocks the save when the disk edits overlap', async () => {
    const { tab } = openTyped('：电脑');
    writeFileIfUnchanged.mockResolvedValueOnce({ status: 'ok', data: false });
    readFile.mockResolvedValueOnce({ status: 'ok', data: DISK });
    mergeEditorText.mockResolvedValueOnce(null);
    expect(await tabsStore.saveTab(tab.id)).toEqual({ status: 'conflict' });
    expect(writeFileIfUnchanged).toHaveBeenCalledOnce();
    expect(tab.externalConflict).toBe(true);
  });
});
