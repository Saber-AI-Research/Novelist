import type { EditorView } from '@codemirror/view';

/** Async file reads must not take focus back from a dialog or another field. */
export function focusOpenedEditor(view: EditorView | null | undefined): void {
  if (!view?.dom.isConnected) return;
  const active = document.activeElement;
  if (active instanceof HTMLElement
    && (active.isContentEditable || active.matches('input, textarea, select'))
    && !view.dom.contains(active)) return;
  // A sidebar multi-selection made while the file was loading: the next key
  // (e.g. Backspace) is meant for those files, not the document.
  if (active instanceof HTMLElement && active.matches('[role="treeitem"]')
    && document.querySelectorAll('[role="treeitem"][aria-selected="true"]').length > 1) return;

  const openLayer = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"], [role="menu"]')]
    .some(layer => !layer.closest('[inert], [hidden]') && layer.getClientRects().length > 0);
  if (!openLayer) view.focus();
}
