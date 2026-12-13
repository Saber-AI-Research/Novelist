import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { extractHeadings } from '$lib/editor/outline';

/**
 * [precision] outline.extractHeadings — walks the CM6 syntax tree and
 * pulls `ATXHeading{n}` nodes into `HeadingItem[]`. Needs a real
 * EditorState with the markdown language so the tree is populated.
 */

function stateFrom(doc: string): EditorState {
  return EditorState.create({ doc, extensions: [markdown()] });
}

describe('[precision] extractHeadings', () => {
  it('returns nothing when no heading has text', () => {
    expect.soft(extractHeadings(stateFrom('just prose here')), 'no headings').toEqual([]);
    // "##" alone is a valid ATXHeading2 but has no text — must be dropped.
    expect.soft(extractHeadings(stateFrom('##')), 'empty-text heading').toEqual([]);
  });

  it('extracts level, trimmed text, and line-start position in document order', () => {
    const cases: Array<[string, string, Array<{ level?: number; text?: string; from?: number }>]> = [
      ['single H1 with trimmed text', '# Title', [{ level: 1, text: 'Title', from: 0 }]],
      [
        'levels 1..6',
        '# A\n## B\n### C\n#### D\n##### E\n###### F',
        [
          { level: 1, text: 'A' },
          { level: 2, text: 'B' },
          { level: 3, text: 'C' },
          { level: 4, text: 'D' },
          { level: 5, text: 'E' },
          { level: 6, text: 'F' },
        ],
      ],
      // "para\n\n" = 6 chars before "## Heading"
      ['position at the start of the heading line', 'para\n\n## Heading', [{ from: 6 }]],
      ['CJK heading text', '# 第一章 开始', [{ text: '第一章 开始' }]],
      ['inline formatting characters preserved', '# Hello **World**', [{ text: 'Hello **World**' }]],
      [
        'document order',
        '# A\n\nbody\n\n## B\n\n### C\n\n# D',
        [{ from: 0 }, { from: 11 }, { from: 17 }, { from: 24 }],
      ],
    ];
    for (const [label, doc, expected] of cases) {
      expect.soft(extractHeadings(stateFrom(doc)), label).toMatchObject(expected);
    }
  });

  it('ignores ATX headings inside blockquotes', () => {
    const doc = '# 正文标题\n\n> # 引用内标题\n> ## 引用二级\n\n## 下一章';
    expect(extractHeadings(stateFrom(doc))).toMatchObject([
      { level: 1, text: '正文标题' },
      { level: 2, text: '下一章' },
    ]);
  });
});
