// @vitest-environment happy-dom
import { describe, expect, it, vi, afterEach } from 'vitest';
import type { EditorView } from '@codemirror/view';
import { focusOpenedEditor } from '$lib/editor/focus-after-open';

function fakeView() {
  const dom = document.createElement('div');
  document.body.append(dom);
  return { dom, focus: vi.fn() } as unknown as EditorView & { focus: ReturnType<typeof vi.fn> };
}

function treeRow(selected: boolean) {
  const row = document.createElement('button');
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-selected', String(selected));
  document.body.append(row);
  return row;
}

describe('focusOpenedEditor', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('focuses the editor after a single file opens from the tree', () => {
    const view = fakeView();
    treeRow(true).focus();
    focusOpenedEditor(view);
    expect(view.focus).toHaveBeenCalledOnce();
  });

  it('leaves focus on a tree multi-selection made while the file loaded', () => {
    const view = fakeView();
    treeRow(true);
    treeRow(true).focus();
    focusOpenedEditor(view);
    expect(view.focus).not.toHaveBeenCalled();
  });

  it('does not take focus from a text field', () => {
    const view = fakeView();
    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    focusOpenedEditor(view);
    expect(view.focus).not.toHaveBeenCalled();
  });
});
