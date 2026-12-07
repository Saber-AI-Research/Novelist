import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view';

/** Keep the mobile caret visible when the IME changes the editor's bounds. */
export const mobileCaretViewport = ViewPlugin.fromClass(class {
  private observer: ResizeObserver | null = null;
  private viewport: VisualViewport | null = null;
  private destroyed = false;

  constructor(private view: EditorView) {
    if (document.documentElement.dataset.mobile !== 'true') return;
    this.observer = new ResizeObserver(this.schedule);
    this.observer.observe(view.scrollDOM);
    this.viewport = window.visualViewport;
    this.viewport?.addEventListener('resize', this.schedule);
    this.viewport?.addEventListener('scroll', this.schedule);
  }

  update(update: ViewUpdate) {
    if (this.observer && (update.focusChanged || update.docChanged || update.selectionSet)) {
      this.schedule();
    }
  }

  private schedule = () => {
    if (this.destroyed) return;
    this.view.requestMeasure({
      key: this,
      read: view => {
        // Table cells and other embedded editing hosts own their own selection.
        if (this.destroyed || view.root.activeElement !== view.contentDOM) return 0;
        const bounds = view.scrollDOM.getBoundingClientRect();
        const viewportTop = this.viewport?.offsetTop ?? 0;
        const viewportBottom = viewportTop + (this.viewport?.height ?? window.innerHeight);
        const top = Math.max(bounds.top, viewportTop) + 8;
        const bottom = Math.min(bounds.bottom, viewportBottom) - 8;
        if (bottom <= top) return 0;
        const head = view.state.selection.main.head;
        const caret = view.coordsAtPos(head);
        // After a large resize the caret's line may already be virtualized.
        const line = caret ? null : view.lineBlockAt(head);
        const caretTop = caret?.top ?? view.documentTop + line!.top * view.scaleY;
        const caretBottom = caret?.bottom ?? view.documentTop + line!.bottom * view.scaleY;
        return (caretBottom > bottom ? caretBottom - bottom : caretTop < top ? caretTop - top : 0) / view.scaleY;
      },
      write: delta => {
        if (!this.destroyed && delta) {
          // Scroll only the editor. Never rewrite the DOM selection or dispatch
          // a transaction while Android's input method owns composition.
          this.view.scrollDOM.scrollTop += delta;
        }
      },
    });
  };

  destroy() {
    this.destroyed = true;
    this.observer?.disconnect();
    this.viewport?.removeEventListener('resize', this.schedule);
    this.viewport?.removeEventListener('scroll', this.schedule);
  }
});
