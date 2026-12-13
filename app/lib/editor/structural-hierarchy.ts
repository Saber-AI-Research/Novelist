import { syntaxTree } from '@codemirror/language';
import { EditorSelection, Prec, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state';
import { EditorView, keymap, type KeyBinding } from '@codemirror/view';
import { blockTransformSpec } from './block-transform';
import { isImeComposing } from './ime-guard';
import { isSlashMenuOpen } from './slash-commands';

interface LineInfo {
  number: number;
  from: number;
  to: number;
  text: string;
}

type StructuralKind = 'quote' | 'unordered-list' | 'task-list';

interface StructuralLine {
  kind: StructuralKind;
  indentLength: number;
  marker: '-' | '*';
}

const INDENT = '  ';
const NON_QUOTE_CONTAINERS = new Set(['FencedCode', 'CodeBlock', 'FrontMatter', 'DisplayMath', 'HTMLBlock']);

interface QuoteSegment {
  from: number;
  gtOffset: number;
  to: number;
}

function parseQuotePrefix(text: string): { segments: QuoteSegment[]; rest: string } {
  const segments: QuoteSegment[] = [];
  let offset = 0;
  let rest = text;
  while (true) {
    const match = /^(?: {0,3}>[ \t]?)/.exec(rest);
    if (!match) break;
    const gtOffset = offset + match[0].indexOf('>');
    const to = offset + match[0].length;
    segments.push({ from: offset, gtOffset, to });
    offset = to;
    rest = rest.slice(match[0].length);
  }
  return { segments, rest };
}

function isInsideNonQuoteContainer(state: EditorState, pos: number): boolean {
  let node = syntaxTree(state).resolveInner(pos, -1);
  while (node) {
    if (NON_QUOTE_CONTAINERS.has(node.name)) return true;
    if (!node.parent) break;
    node = node.parent;
  }
  return false;
}

export function blockquoteEnterSpec(state: EditorState): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length === 0) return null;

  const seenLines = new Set<number>();
  for (const range of state.selection.ranges) {
    if (!range.empty) return null;
    if (isInsideNonQuoteContainer(state, range.head)) return null;
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) return null;
    seenLines.add(line.number);

    const { segments, rest } = parseQuotePrefix(line.text);
    if (segments.length === 0 || rest.trim() !== '') return null;
    if (range.head <= line.from + segments[segments.length - 1].gtOffset) return null;
  }

  const tr = state.changeByRange(range => {
    const line = state.doc.lineAt(range.head);
    const { segments } = parseQuotePrefix(line.text);
    const lastSeg = segments[segments.length - 1];

    if (segments.length === 1) {
      let deleteFromLine = line.number;
      while (deleteFromLine > 1 && !seenLines.has(deleteFromLine - 1)) {
        const prev = state.doc.line(deleteFromLine - 1);
        const prevParsed = parseQuotePrefix(prev.text);
        if (prevParsed.segments.length > 0 && prevParsed.rest.trim() === '') {
          deleteFromLine -= 1;
        } else {
          break;
        }
      }
      const firstDeletedLine = state.doc.line(deleteFromLine);
      const aboveLine = deleteFromLine > 1 ? state.doc.line(deleteFromLine - 1) : null;
      const hasQuoteAbove =
        aboveLine !== null && parseQuotePrefix(aboveLine.text).segments.length > 0;
      const insert = hasQuoteAbove ? state.lineBreak : '';
      return {
        changes: { from: firstDeletedLine.from, to: line.to, insert },
        range: EditorSelection.cursor(firstDeletedLine.from + insert.length),
      };
    }

    const beforeLast = line.text.slice(0, lastSeg.from);
    const insert = /[ \t]$/.test(beforeLast) ? '' : ' ';
    const changeFrom = line.from + lastSeg.from;
    return {
      changes: { from: changeFrom, to: line.to, insert },
      range: EditorSelection.cursor(changeFrom + insert.length),
    };
  });

  return {
    changes: tr.changes,
    selection: tr.selection,
    scrollIntoView: true,
    userEvent: 'input',
  };
}

export function blockquoteShiftEnterSpec(state: EditorState): TransactionSpec | null {
  if (state.readOnly || state.selection.ranges.length === 0) return null;

  const seenLines = new Set<number>();
  for (const range of state.selection.ranges) {
    if (!range.empty) return null;
    if (isInsideNonQuoteContainer(state, range.head)) return null;
    const line = state.doc.lineAt(range.head);
    if (seenLines.has(line.number)) return null;
    seenLines.add(line.number);

    const { segments } = parseQuotePrefix(line.text);
    if (segments.length === 0) return null;
    if (range.head <= line.from + segments[0].gtOffset) return null;
  }

  const tr = state.changeByRange(range => {
    const line = state.doc.lineAt(range.head);
    const { segments } = parseQuotePrefix(line.text);
    const activeDepth = segments.filter(seg => range.head > line.from + seg.gtOffset).length;
    const nextPrefix = '> '.repeat(activeDepth);

    let replaceFrom = range.head;
    while (replaceFrom > line.from && /[ \t]/.test(line.text[replaceFrom - line.from - 1])) {
      replaceFrom -= 1;
    }
    const insert = state.lineBreak + nextPrefix;
    return {
      changes: { from: replaceFrom, to: range.head, insert },
      range: EditorSelection.cursor(replaceFrom + insert.length),
    };
  });

  return {
    changes: tr.changes,
    selection: tr.selection,
    scrollIntoView: true,
    userEvent: 'input',
  };
}

export function handleBlockquoteEnter(view: EditorView): boolean {
  if (isImeComposing(view) || isSlashMenuOpen(view.state)) return false;
  const spec = blockquoteEnterSpec(view.state);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
}

export function handleBlockquoteShiftEnter(view: EditorView): boolean {
  if (isImeComposing(view) || isSlashMenuOpen(view.state)) return false;
  const spec = blockquoteShiftEnterSpec(view.state);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
}

export const blockquoteKeymap: readonly KeyBinding[] = [
  { key: 'Enter', run: handleBlockquoteEnter, shift: handleBlockquoteShiftEnter },
];

export const blockquoteKeymapExtension = Prec.high(keymap.of(blockquoteKeymap));

function buildBlockquotePasteEdit(
  state: EditorState,
  rawFrom: number,
  rawTo: number,
  inputLines: readonly string[],
): { from: number; to: number; insert: string } | null {
  const from = Math.min(rawFrom, rawTo);
  const to = Math.max(rawFrom, rawTo);
  if (isInsideNonQuoteContainer(state, from)) return null;

  const startLine = state.doc.lineAt(from);
  const { segments } = parseQuotePrefix(startLine.text);
  if (segments.length === 0 || from <= startLine.from + segments[0].gtOffset) return null;

  const activeDepth = segments.filter(seg => from > startLine.from + seg.gtOffset).length;
  const lastActiveSeg = segments[activeDepth - 1];
  const beforeCursorAfterQuote = startLine.text.slice(lastActiveSeg.to, from - startLine.from);
  const isAtEmptyQuoteStart = beforeCursorAfterQuote.trim() === '';

  const nonBlank = inputLines.filter(line => line.trim() !== '');
  const allAlreadyQuoted =
    isAtEmptyQuoteStart && nonBlank.length > 0 && nonBlank.every(line => /^ {0,3}>/.test(line));
  const lines = allAlreadyQuoted
    ? inputLines.map(line => line.replace(/^ {0,3}>[ \t]?/, ''))
    : [...inputLines];

  let replaceFrom = from;
  if (lines[0].trim() === '' && isAtEmptyQuoteStart) {
    while (replaceFrom > startLine.from && /[ \t]/.test(startLine.text[replaceFrom - startLine.from - 1])) {
      replaceFrom -= 1;
    }
  }

  const fullPrefix = '> '.repeat(activeDepth);
  const blankPrefix = fullPrefix.trimEnd();
  const endLine = state.doc.lineAt(to);
  const hasTrailingTextAfterTo = state.doc.sliceString(to, endLine.to).trim() !== '';

  const formatted = lines.map((line, index) => {
    if (index === 0) {
      if (line.trim() === '' && replaceFrom < from) return '';
      if (
        replaceFrom > startLine.from &&
        startLine.text[replaceFrom - startLine.from - 1] === '>' &&
        line.length > 0 &&
        !/^[ \t]/.test(line)
      ) {
        return ` ${line}`;
      }
      return line;
    }
    if (line.trim() === '') {
      return index === lines.length - 1 && !hasTrailingTextAfterTo ? fullPrefix : blankPrefix;
    }
    return `${fullPrefix}${line}`;
  });

  return {
    from: replaceFrom,
    to,
    insert: formatted.join(state.lineBreak),
  };
}

export function blockquotePasteSpec(
  state: EditorState,
  rawText: string,
  targetRange?: { from: number; to: number },
): TransactionSpec | null {
  if (state.readOnly || !rawText || !/[\r\n]/.test(rawText) || typeof state.doc?.lineAt !== 'function') {
    return null;
  }

  const rawLines = rawText.replace(/\r\n?/g, '\n').split('\n');
  if (rawLines.length <= 1) return null;

  if (targetRange) {
    const edit = buildBlockquotePasteEdit(state, targetRange.from, targetRange.to, rawLines);
    if (!edit) return null;
    return {
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: EditorSelection.cursor(edit.from + edit.insert.length),
      scrollIntoView: true,
      userEvent: 'input.paste',
    };
  }

  if (state.selection.ranges.length === 0) return null;
  if (state.selection.ranges.length > 1 && rawLines.length === state.selection.ranges.length) return null;

  const edits = state.selection.ranges.map(range =>
    buildBlockquotePasteEdit(state, range.from, range.to, rawLines),
  );
  if (edits.every(edit => edit === null)) return null;

  let prevTo = -1;
  let prevFrom = -1;
  for (const edit of edits) {
    if (!edit) continue;
    if (prevTo !== -1 && (edit.from < prevTo || edit.from === prevFrom)) return null;
    prevFrom = edit.from;
    prevTo = edit.to;
  }

  const tr = state.changeByRange(range => {
    const edit = buildBlockquotePasteEdit(state, range.from, range.to, rawLines);
    if (!edit) {
      const plain = rawLines.join(state.lineBreak);
      return {
        changes: { from: range.from, to: range.to, insert: plain },
        range: EditorSelection.cursor(range.from + plain.length),
      };
    }
    return {
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      range: EditorSelection.cursor(edit.from + edit.insert.length),
    };
  });

  return {
    changes: tr.changes,
    selection: tr.selection,
    scrollIntoView: true,
    userEvent: 'input.paste',
  };
}

export const blockquotePasteHandler = EditorView.domEventHandlers({
  paste(event: ClipboardEvent, view: EditorView) {
    if (view.state.readOnly || isImeComposing(view) || isSlashMenuOpen(view.state)) return false;
    const items = event.clipboardData?.items;
    if (items && Array.from(items).some(item => item.type.startsWith('image/'))) return false;

    const text = event.clipboardData?.getData('text/plain') ?? '';
    const spec = blockquotePasteSpec(view.state, text);
    if (!spec) return false;

    event.preventDefault();
    view.dispatch(spec);
    return true;
  },
});

export const selectedQuoteInputHandler = EditorView.inputHandler.of((view, from, to, text) => {
  if (text !== '>' || from === to) return false;
  if (isImeComposing(view) || isSlashMenuOpen(view.state)) return false;
  const spec = blockTransformSpec(view.state, 'quote', EditorSelection.single(from, to));
  if (!spec) return false;
  view.dispatch(spec);
  return true;
});

export const structuralHierarchyKeymap: readonly KeyBinding[] = [
  { key: 'Tab', run: view => applyStructuralHierarchy(view, 'indent') },
  { key: 'Shift-Tab', run: view => applyStructuralHierarchy(view, 'outdent') },
];

export function applyStructuralHierarchy(view: EditorView, direction: 'indent' | 'outdent'): boolean {
  if (isImeComposing(view) || isSlashMenuOpen(view.state)) return false;
  const spec = structuralHierarchySpec(view.state, direction);
  if (!spec) return false;
  view.dispatch(spec);
  return true;
}

export function structuralHierarchySpec(state: EditorState, direction: 'indent' | 'outdent'): TransactionSpec | null {
  const lines = touchedLines(state);
  if (lines.length === 0) return null;

  const parsed = lines.map(line => ({ line, structural: parseStructuralLine(line.text) }));
  const nonblank = parsed.filter(({ line }) => line.text.trim() !== '');
  if (nonblank.length === 0) return null;
  if (nonblank.some(({ structural }) => !structural)) return null;

  const changes: ChangeSpec[] = [];
  for (const { line, structural } of parsed) {
    if (!structural) continue;
    const change = direction === 'indent'
      ? indentChange(line, structural)
      : outdentChange(line, structural);
    if (change) changes.push(change);
  }

  if (changes.length === 0) return null;
  const changeDesc = state.changes(changes);
  return {
    changes,
    selection: state.selection.map(changeDesc, 1),
  };
}

function touchedLines(state: EditorState): LineInfo[] {
  const lineNumbers = new Set<number>();
  for (const range of state.selection.ranges) {
    const from = Math.min(range.from, range.to);
    const to = Math.max(range.from, range.to);
    const first = state.doc.lineAt(from);
    const lastPos = range.empty ? from : Math.max(from, to - 1);
    const last = state.doc.lineAt(lastPos);
    for (let number = first.number; number <= last.number; number += 1) {
      lineNumbers.add(number);
    }
  }
  return [...lineNumbers]
    .sort((a, b) => a - b)
    .map(number => {
      const line = state.doc.line(number);
      return { number, from: line.from, to: line.to, text: line.text };
    });
}

function parseStructuralLine(text: string): StructuralLine | null {
  const quote = /^(?: {0,3}>[ \t]?)/.exec(text);
  if (quote) return { kind: 'quote', indentLength: 0, marker: '-' };

  const task = /^([ \t]*)([-*])[ \t]+\[([ xX])\][ \t]+/.exec(text);
  if (task) return { kind: 'task-list', indentLength: task[1].length, marker: task[2] as '-' | '*' };

  const unordered = /^([ \t]*)([-*])[ \t]+/.exec(text);
  if (unordered) return { kind: 'unordered-list', indentLength: unordered[1].length, marker: unordered[2] as '-' | '*' };

  return null;
}

function indentChange(line: LineInfo, structural: StructuralLine): ChangeSpec {
  if (structural.kind === 'quote') return { from: line.from, insert: '> ' };
  return { from: line.from, insert: INDENT };
}

function outdentChange(line: LineInfo, structural: StructuralLine): ChangeSpec | null {
  if (structural.kind === 'quote') {
    const quote = /^(?: {0,3}>[ \t]?)/.exec(line.text);
    return quote ? { from: line.from, to: line.from + quote[0].length, insert: '' } : null;
  }

  if (structural.indentLength <= 0) return null;
  const remove = Math.min(INDENT.length, structural.indentLength);
  return { from: line.from, to: line.from + remove, insert: '' };
}
