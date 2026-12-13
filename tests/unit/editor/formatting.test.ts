import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { markdown } from '@codemirror/lang-markdown';
import { insertTable, toggleWrap, toggleLinePrefix } from '$lib/editor/formatting';

/**
 * Unit tests for `toggleWrap`.
 *
 * The interesting case is Case 3 (cursor inside an inline node with no
 * selection): Cmd-B inside `**姓名**` must strip the `**` delimiters instead
 * of wrapping into `****姓名****`. This requires the syntax-tree walk to run
 * against a real CM6 state, so we boot an `EditorView` attached to the
 * happy-dom document.
 */
function makeView(doc: string): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [markdown()],
  });
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  return new EditorView({ state, parent });
}

describe('toggleWrap', () => {
  let view: EditorView | null = null;

  beforeEach(() => { view = null; });
  afterEach(() => {
    if (view) { view.destroy(); view = null; }
    document.body.innerHTML = '';
  });

  it('wraps a plain selection with **', () => {
    view = makeView('hello world');
    view.dispatch({ selection: { anchor: 6, head: 11 } }); // "world"
    toggleWrap(view, '**');
    expect(view.state.doc.toString()).toBe('hello **world**');
  });

  it('strips ** when the selection covers or sits just inside the markers', () => {
    for (const [label, anchor, head] of [
      ['selection already wraps the markers', 6, 15], // "**world**"
      ['markers immediately surround the selection', 8, 13], // "world"
    ] as const) {
      view = makeView('hello **world**');
      view.dispatch({ selection: { anchor, head } });
      toggleWrap(view, '**');
      expect.soft(view.state.doc.toString(), label).toBe('hello world');
      view.destroy();
      view = null;
    }
  });

  it('strips the enclosing inline node when the caret sits inside it with no selection', () => {
    const cases: Array<[string, string, number, string, string]> = [
      // Layout: "**姓名**:" — caret between 姓 and 名 is char-index 3 (after "**姓").
      ['bold run (CJK)', '**姓名**:', 3, '**', '姓名:'],
      // Caret right before the closing ** — CM6 sometimes resolves this to the
      // marker node itself, so both resolution directions must be considered.
      ['trailing edge of a bold run', '**hi**', 4, '**', 'hi'],
      // Cursor inside "bold" (between 'b' and 'o')
      ['bold run with surrounding text', 'alpha **bold** beta', 8, '**', 'alpha bold beta'],
      ['italic (*) Emphasis node', 'hello *world*', 9, '*', 'hello world'],
      ['inline code', 'run `npm test` here', 7, '`', 'run npm test here'],
    ];
    for (const [label, doc, anchor, marker, expected] of cases) {
      view = makeView(doc);
      view.dispatch({ selection: { anchor } });
      toggleWrap(view, marker);
      expect.soft(view.state.doc.toString(), label).toBe(expected);
      view.destroy();
      view = null;
    }
  });

  it('[regression] Cmd+B with the caret right after **x** keeps the caret after the text', () => {
    view = makeView('a **bold**\nnext');
    view.dispatch({ selection: { anchor: 10 } }); // right after the closing **
    toggleWrap(view, '**');
    expect(view.state.doc.toString()).toBe('a bold\nnext');
    expect(view.state.selection.main.head).toBe(6); // end of "bold", same line
  });

  it('[regression] Cmd+B with the caret after **x** at the end of the document does not throw', () => {
    view = makeView('**x**');
    view.dispatch({ selection: { anchor: 5 } });
    expect(() => toggleWrap(view!, '**')).not.toThrow();
    expect(view.state.doc.toString()).toBe('x');
    expect(view.state.selection.main.head).toBe(1);
  });

  it('keeps a selection on the same text when stripping via the syntax tree', () => {
    view = makeView('a **bold** b');
    view.dispatch({ selection: { anchor: 5, head: 8 } }); // "old"
    toggleWrap(view, '**');
    expect(view.state.doc.toString()).toBe('a bold b');
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe('old');
  });
});

describe('toggleLinePrefix', () => {
  let view: EditorView | null = null;

  afterEach(() => {
    if (view) { view.destroy(); view = null; }
    document.body.innerHTML = '';
  });

  it('[regression] turning a heading off with the caret at column 0 of the document', () => {
    view = makeView('# Title\nbody');
    view.dispatch({ selection: { anchor: 0 } });
    expect(() => toggleLinePrefix(view!, '#')).not.toThrow();
    expect(view.state.doc.toString()).toBe('Title\nbody');
    expect(view.state.selection.main.head).toBe(0);
  });

  it('[regression] turning a heading off at column 0 does not select the previous line break', () => {
    view = makeView('intro\n# Title');
    view.dispatch({ selection: { anchor: 6 } });
    toggleLinePrefix(view, '#');
    expect(view.state.doc.toString()).toBe('intro\nTitle');
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBe(6);
  });

  it('turning a heading on keeps the caret on the same text', () => {
    view = makeView('Title');
    view.dispatch({ selection: { anchor: 2 } });
    toggleLinePrefix(view, '##');
    expect(view.state.doc.toString()).toBe('## Title');
    expect(view.state.selection.main.head).toBe(5);
  });

  it('changing heading level replaces the existing marker', () => {
    view = makeView('### Title');
    view.dispatch({ selection: { anchor: 0 } });
    toggleLinePrefix(view, '#');
    expect(view.state.doc.toString()).toBe('# Title');
    expect(view.state.selection.main.head).toBe(2);
  });

  it('[regression] keeps a leading #hashtag when adding a heading', () => {
    view = makeView('#话题 text');
    view.dispatch({ selection: { anchor: 0 } });
    toggleLinePrefix(view, '#');
    expect(view.state.doc.toString()).toBe('# #话题 text');
  });
});

describe('insertTable', () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    document.body.innerHTML = '';
  });
  const table = (cell = '') => `| Column 1 | Column 2 | Column 3 |\n| --- | --- | --- |\n| ${cell} |  |  |`;

  it('starts a separate block after a line of text and puts the caret in the first cell', () => {
    view = makeView('第一段。\n第二段。');
    view.dispatch({ selection: { anchor: 2 } });
    insertTable(view);
    expect(view.state.doc.toString()).toBe(`第一段。\n\n${table()}\n\n第二段。`);
    view.dispatch(view.state.replaceSelection('甲'));
    expect(view.state.doc.toString()).toContain(table('甲'));
  });

  it('uses a blank line in place, still apart from the text above', () => {
    view = makeView('第一段。\n');
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    insertTable(view);
    expect(view.state.doc.toString()).toBe(`第一段。\n\n${table()}`);
  });
});
