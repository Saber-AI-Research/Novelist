import { type Extension, type Range, type Text } from '@codemirror/state';
import { EditorView, ViewPlugin, type ViewUpdate, Decoration, type DecorationSet } from '@codemirror/view';
import type { ProseFocusMode } from '$lib/stores/ui.svelte';

/**
 * Typewriter scrolling — keeps the cursor line vertically centered.
 * Uses instant scroll to avoid fighting with typing cadence.
 */
export const typewriterPlugin = ViewPlugin.fromClass(
  class {
    private raf: number | null = null;

    update(update: ViewUpdate) {
      if (update.selectionSet || update.docChanged) {
        if (this.raf !== null) cancelAnimationFrame(this.raf);
        this.raf = requestAnimationFrame(() => {
          this.raf = null;
          const { view } = update;
          const head = view.state.selection.main.head;
          const coords = view.coordsAtPos(head);
          if (coords) {
            const editorRect = view.dom.getBoundingClientRect();
            const centerY = editorRect.top + editorRect.height / 2;
            const offset = coords.top - centerY;
            if (Math.abs(offset) > 10) {
              view.scrollDOM.scrollBy({ top: offset, behavior: 'instant' });
            }
          }
        });
      }
    }

    destroy() {
      if (this.raf !== null) cancelAnimationFrame(this.raf);
    }
  }
);

const dimLine = Decoration.line({ class: 'cm-novelist-zen-dim' });

/**
 * Line focus — dims every logical line except the cursor's current line.
 *
 * Built synchronously in `update`: CodeMirror reads plugin decorations only
 * during an update, so a set assigned later (e.g. in an animation frame)
 * would show one step behind.
 *
 * Optimizations:
 * - Caches the focused line number; skips rebuild if the cursor is still on it
 * - Does NOT call view.requestMeasure() (let CM6 schedule its own layout)
 * - Only processes visible lines
 */
export const lineFocusPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    private lastFocusedLine = -1;

    constructor(view: EditorView) {
      this.decorations = this.buildDim(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = this.buildDim(update.view);
        return;
      }

      if (update.selectionSet) {
        const { state } = update.view;
        const cursorLine = state.doc.lineAt(state.selection.main.head).number;
        if (cursorLine !== this.lastFocusedLine) this.decorations = this.buildDim(update.view);
      }
    }

    buildDim(view: EditorView): DecorationSet {
      const { state } = view;
      const cursorLine = state.doc.lineAt(state.selection.main.head).number;
      this.lastFocusedLine = cursorLine;

      const decos: Range<Decoration>[] = [];
      for (const { from, to } of view.visibleRanges) {
        const startLine = state.doc.lineAt(from).number;
        const endLine = state.doc.lineAt(to).number;
        for (let i = startLine; i <= endLine; i++) {
          if (i !== cursorLine) {
            decos.push(dimLine.range(state.doc.line(i).from));
          }
        }
      }

      return Decoration.set(decos, true);
    }
  },
  { decorations: (v) => v.decorations }
);

function stripQuotePrefix(text: string): { depth: number; rest: string } {
  let depth = 0;
  let rest = text;
  while (true) {
    const match = /^(?: {0,3}>[ \t]?)/.exec(rest);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

function isParagraphBoundary(text: string): boolean {
  const trimmed = stripQuotePrefix(text).rest.trim();
  if (!trimmed) return true;
  if (/^#{1,6}(\s|$)/.test(trimmed)) return true;
  if (/^(```|~~~)/.test(trimmed)) return true;
  if (/^(\*\s*\*\s*\*|-\s*-\s*-|_\s*_\s*_)[\s*\-_]*$/.test(trimmed)) return true;
  return false;
}

/**
 * Find the contiguous prose paragraph line range containing `lineNumber`.
 * Stops at blank lines, ATX headings, fenced code blocks, horizontal rules,
 * and blockquote depth transitions.
 */
export function findParagraphLineRange(
  doc: Text,
  lineNumber: number,
): { startLine: number; endLine: number } {
  const clamped = Math.max(1, Math.min(doc.lines, lineNumber));
  const activeText = doc.line(clamped).text;
  if (isParagraphBoundary(activeText)) {
    return { startLine: clamped, endLine: clamped };
  }
  const activeDepth = stripQuotePrefix(activeText).depth;
  const sameParagraphLine = (text: string) =>
    stripQuotePrefix(text).depth === activeDepth && !isParagraphBoundary(text);

  let startLine = clamped;
  while (startLine > 1 && sameParagraphLine(doc.line(startLine - 1).text)) {
    startLine -= 1;
  }
  let endLine = clamped;
  while (endLine < doc.lines && sameParagraphLine(doc.line(endLine + 1).text)) {
    endLine += 1;
  }
  return { startLine, endLine };
}

const CLOSING_PUNCT = `"'”’」』）】》)]}`;
const CJK_TERMINATORS = '。！？；';
const WESTERN_TERMINATORS = '.!?…';
const ABBREV_RE = /(?:^|[\s"“'(\[])(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)$/i;

/**
 * Find the sentence span `[from, to)` on a single line containing `offsetInLine`.
 * Handles both Western punctuation (`.!?…`) and CJK punctuation (`。！？；`),
 * including trailing closing quotation marks and brackets.
 */
export function findSentenceSpan(
  text: string,
  offsetInLine: number,
): { from: number; to: number } {
  const n = text.length;
  if (n === 0) return { from: 0, to: 0 };

  const skipWs = (idx: number): number => {
    let k = idx;
    while (k < n && /\s/.test(text[k])) k += 1;
    return k;
  };

  const spans: Array<{ from: number; to: number }> = [];
  let start = skipWs(0);

  for (let i = start; i < n; i += 1) {
    const ch = text[i];
    if (CJK_TERMINATORS.includes(ch)) {
      let j = i + 1;
      while (j < n && (CJK_TERMINATORS.includes(text[j]) || text[j] === '…')) j += 1;
      while (j < n && CLOSING_PUNCT.includes(text[j])) j += 1;
      spans.push({ from: start, to: j });
      start = skipWs(j);
      i = start - 1;
    } else if (WESTERN_TERMINATORS.includes(ch)) {
      let j = i + 1;
      while (j < n && WESTERN_TERMINATORS.includes(text[j])) j += 1;
      let k = j;
      while (k < n && CLOSING_PUNCT.includes(text[k])) k += 1;
      const isSingleDotAbbrev =
        ch === '.' && j === i + 1 && ABBREV_RE.test(text.slice(Math.max(0, i - 8), i));
      const followedByBreak = k === n || /\s/.test(text[k]);
      if (!isSingleDotAbbrev && followedByBreak) {
        spans.push({ from: start, to: k });
        start = skipWs(k);
        i = start - 1;
      } else {
        i = j - 1;
      }
    }
  }

  if (start < n) {
    spans.push({ from: start, to: n });
  }
  if (spans.length === 0) return { from: 0, to: n };

  const clamped = Math.max(0, Math.min(n, offsetInLine));
  for (const span of spans) {
    if (clamped <= span.to) return span;
  }
  return spans[spans.length - 1];
}

const focusDimLine = Decoration.line({ class: 'cm-novelist-focus-dim' });
const focusMidLine = Decoration.line({ class: 'cm-novelist-focus-mid' });
const focusDimInline = Decoration.mark({ class: 'cm-novelist-focus-dim-inline' });
const focusMidInline = Decoration.mark({ class: 'cm-novelist-focus-mid-inline' });

/**
 * Progressive prose focus highlighting:
 * - `'off'`: no dimming
 * - `'paragraph'`: dims lines outside the active paragraph
 * - `'sentence'`: dims everything except the active sentence
 * - `'both'`: dims outside the paragraph deeply, and non-active sentences inside
 *   the active paragraph softly (Ishmael-style two-level hierarchy)
 */
export function createProseFocusExtension(mode: ProseFocusMode): Extension {
  if (mode === 'off') return [];

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private lastKey = '';

      constructor(view: EditorView) {
        this.decorations = this.build(view);
      }

      update(update: ViewUpdate) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.build(update.view);
          return;
        }
        if (update.selectionSet) {
          const nextKey = this.computeKey(update.view);
          if (nextKey !== this.lastKey) {
            this.decorations = this.build(update.view);
          }
        }
      }

      private computeKey(view: EditorView): string {
        const { state } = view;
        const head = state.selection.main.head;
        const line = state.doc.lineAt(head);
        if (mode === 'paragraph') return `p:${line.number}`;
        const span = findSentenceSpan(line.text, head - line.from);
        return `${mode}:${line.number}:${span.from}:${span.to}`;
      }

      private build(view: EditorView): DecorationSet {
        const { state } = view;
        const head = state.selection.main.head;
        const cursorLine = state.doc.lineAt(head);
        const { startLine, endLine } = findParagraphLineRange(state.doc, cursorLine.number);
        const span =
          mode === 'sentence' || mode === 'both'
            ? findSentenceSpan(cursorLine.text, head - cursorLine.from)
            : null;
        this.lastKey =
          mode === 'paragraph'
            ? `p:${cursorLine.number}`
            : `${mode}:${cursorLine.number}:${span!.from}:${span!.to}`;

        const decos: Range<Decoration>[] = [];
        let lastSeenLine = 0;

        for (const { from, to } of view.visibleRanges) {
          const rangeStart = Math.max(lastSeenLine + 1, state.doc.lineAt(from).number);
          const rangeEnd = state.doc.lineAt(to).number;
          for (let i = rangeStart; i <= rangeEnd; i += 1) {
            lastSeenLine = i;
            const line = state.doc.line(i);
            const inPara = i >= startLine && i <= endLine;

            if (mode === 'paragraph') {
              if (!inPara) decos.push(focusDimLine.range(line.from));
            } else if (mode === 'sentence') {
              if (i !== cursorLine.number) {
                decos.push(focusDimLine.range(line.from));
              } else if (span && line.length > 0) {
                if (span.from > 0) {
                  decos.push(focusDimInline.range(line.from, line.from + span.from));
                }
                if (span.to < line.length) {
                  decos.push(focusDimInline.range(line.from + span.to, line.to));
                }
              }
            } else {
              // 'both': paragraph & sentence two-tier focus
              if (!inPara) {
                decos.push(focusDimLine.range(line.from));
              } else if (i !== cursorLine.number) {
                decos.push(focusMidLine.range(line.from));
              } else if (span && line.length > 0) {
                if (span.from > 0) {
                  decos.push(focusMidInline.range(line.from, line.from + span.from));
                }
                if (span.to < line.length) {
                  decos.push(focusMidInline.range(line.from + span.to, line.to));
                }
              }
            }
          }
        }

        return Decoration.set(decos, true);
      }
    },
    { decorations: (v) => v.decorations },
  );
}
