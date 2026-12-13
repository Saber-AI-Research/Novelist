import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  typewriterPlugin,
  lineFocusPlugin,
  findParagraphLineRange,
  findSentenceSpan,
  createProseFocusExtension,
} from '$lib/editor/zen';

/**
 * [precision] zen — typewriterPlugin and lineFocusPlugin are CM6
 * ViewPlugins. Their effects (scroll / dim decorations) depend on layout,
 * which is not testable under happy-dom. What IS testable and worth
 * guarding: they install cleanly (no constructor/update throws) and the
 * line-focus plugin publishes a DecorationSet via its own
 * `decorations` field.
 */

function mountWith(doc: string, ...plugins: any[]): EditorView {
  const state = EditorState.create({ doc, extensions: plugins });
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  return new EditorView({ state, parent });
}

describe('[precision] typewriterPlugin', () => {
  it('installs on an EditorView without throwing', () => {
    const view = mountWith('line one\nline two', typewriterPlugin);
    try {
      // Triggering a selection change exercises the update path — even if
      // coordsAtPos returns null in happy-dom, update must not throw.
      view.dispatch({ selection: { anchor: 3 } });
    } finally {
      view.destroy();
      document.body.innerHTML = '';
    }
  });
});

describe('[precision] lineFocusPlugin', () => {
  it('survives a doc-change update (viewport path)', () => {
    const view = mountWith('hello', lineFocusPlugin);
    try {
      view.dispatch({ changes: { from: 5, insert: ' world' } });
      const field = view.plugin(lineFocusPlugin);
      expect(field).toBeTruthy();
    } finally {
      view.destroy();
      document.body.innerHTML = '';
    }
  });

  it('[regression] re-dims synchronously when the caret moves to another line', () => {
    const view = mountWith('one\ntwo\nthree', lineFocusPlugin);
    const dimmedLines = () => {
      const starts: number[] = [];
      const iter = view.plugin(lineFocusPlugin)!.decorations.iter();
      for (; iter.value; iter.next()) starts.push(view.state.doc.lineAt(iter.from).number);
      return starts;
    };
    try {
      expect(dimmedLines()).toEqual([2, 3]);
      view.dispatch({ selection: { anchor: view.state.doc.line(2).from } }); // ArrowDown
      expect(dimmedLines()).toEqual([1, 3]);
    } finally {
      view.destroy();
      document.body.innerHTML = '';
    }
  });
});

describe('[precision] prose focus helpers', () => {
  it('finds blank-line-delimited paragraph line ranges', () => {
    const doc = EditorState.create({
      doc: ['First line', 'Second line', '', 'Para two line 1', 'Para two line 2', '   ', 'Last'].join('\n'),
    }).doc;

    expect(findParagraphLineRange(doc, 1)).toEqual({ startLine: 1, endLine: 2 });
    expect(findParagraphLineRange(doc, 2)).toEqual({ startLine: 1, endLine: 2 });
    expect(findParagraphLineRange(doc, 3)).toEqual({ startLine: 3, endLine: 3 });
    expect(findParagraphLineRange(doc, 4)).toEqual({ startLine: 4, endLine: 5 });
    expect(findParagraphLineRange(doc, 5)).toEqual({ startLine: 4, endLine: 5 });
    expect(findParagraphLineRange(doc, 7)).toEqual({ startLine: 7, endLine: 7 });
  });

  it('treats empty > lines, quoted headings/rules, and quote depth changes as paragraph boundaries', () => {
    const doc = EditorState.create({
      doc: [
        '普通正文',
        '> 引用第一行',
        '> 引用第二行',
        '>',
        '> # 引用标题',
        '> 第三段',
        '> > 二层引用',
        '> > 二层续行',
      ].join('\n'),
    }).doc;

    expect(findParagraphLineRange(doc, 1)).toEqual({ startLine: 1, endLine: 1 });
    expect(findParagraphLineRange(doc, 2)).toEqual({ startLine: 2, endLine: 3 });
    expect(findParagraphLineRange(doc, 3)).toEqual({ startLine: 2, endLine: 3 });
    expect(findParagraphLineRange(doc, 4)).toEqual({ startLine: 4, endLine: 4 });
    expect(findParagraphLineRange(doc, 5)).toEqual({ startLine: 5, endLine: 5 });
    expect(findParagraphLineRange(doc, 6)).toEqual({ startLine: 6, endLine: 6 });
    expect(findParagraphLineRange(doc, 7)).toEqual({ startLine: 7, endLine: 8 });
    expect(findParagraphLineRange(doc, 8)).toEqual({ startLine: 7, endLine: 8 });
  });

  it('finds Western and CJK sentence spans including closing punctuation and quotes', () => {
    const cases = [
      {
        name: 'English middle sentence',
        text: 'First sentence. Second sentence! Third one?',
        offset: 20,
        expected: 'Second sentence!',
      },
      {
        name: 'English first sentence with ellipsis',
        text: 'Wait... Next part.',
        offset: 2,
        expected: 'Wait...',
      },
      {
        name: 'Quoted dialogue sentence',
        text: '"Watch out!" he whispered. Quiet now.',
        offset: 5,
        expected: '"Watch out!"',
      },
      {
        name: 'CJK sentences',
        text: '第一句话写完。第二句在这里！最后一句？',
        offset: 9,
        expected: '第二句在这里！',
      },
      {
        name: 'CJK sentence ending with closing quote',
        text: '他说：「今晚出发。」接着关上了门。',
        offset: 4,
        expected: '他说：「今晚出发。」',
      },
    ];

    for (const tc of cases) {
      const span = findSentenceSpan(tc.text, tc.offset);
      expect(tc.text.slice(span.from, span.to).trim(), tc.name).toBe(tc.expected);
    }
  });

  it('installs createProseFocusExtension cleanly across all modes', () => {
    const modes = ['off', 'paragraph', 'sentence', 'both'] as const;
    for (const mode of modes) {
      const view = mountWith('Alpha. Beta.\n\nGamma.', createProseFocusExtension(mode));
      try {
        view.dispatch({ selection: { anchor: 8 } });
        view.dispatch({ changes: { from: 0, insert: 'Zero. ' } });
      } finally {
        view.destroy();
        document.body.innerHTML = '';
      }
    }
  });
});
