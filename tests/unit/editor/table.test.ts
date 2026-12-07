import { describe, it, expect } from 'vitest';
import {
  parseCells,
  parseMarkdownTable,
  renderInlineMarkdown,
  cellDomToMarkdown,
  serializeTable,
  insertRow,
  deleteRow,
  insertColumn,
  deleteColumn,
  setAlignment,
  type ParsedTable,
} from '../../../app/lib/editor/table';

/**
 * Table feature tests.
 *
 * Covers the pure logic in table.ts:
 * - GFM table parsing (headers, alignment, rows, `\|` escapes)
 * - Inline markdown → HTML rendering in cells
 * - DOM → markdown serialization of edited cells
 * - Compact source serialization + structural model mutations
 *
 * The interactive CodeMirror widget is covered by
 * tests/integration/editor/table-runtime.test.ts (commit rules, shortcut
 * propagation) and E2E tests (tests/e2e/specs/table-edit.spec.ts).
 */

// ── Table parsing ──

describe('parseMarkdownTable', () => {
  it('parses headers and rows, keeping escaped pipes and CJK intact', () => {
    const cases: Array<[string, string, string[], string[][]]> = [
      [
        'basic 3-column table',
        `| Name | Age | City |
| --- | --- | --- |
| Alice | 30 | NYC |
| Bob | 25 | LA |`,
        ['Name', 'Age', 'City'],
        [['Alice', '30', 'NYC'], ['Bob', '25', 'LA']],
      ],
      ['header-only table', `| A | B |\n| --- | --- |`, ['A', 'B'], []],
      [
        'CJK cells',
        `| 姓名 | 年龄 | 城市 |
| --- | --- | --- |
| 小明 | 25 | 北京 |`,
        ['姓名', '年龄', '城市'],
        [['小明', '25', '北京']],
      ],
      ['escaped pipe in one cell', `| A | B |\n| --- | --- |\n| a \\| b | c |`, ['A', 'B'], [['a \\| b', 'c']]],
    ];
    for (const [label, md, headers, rows] of cases) {
      const result = parseMarkdownTable(md);
      expect.soft(result?.headers, label).toEqual(headers);
      expect.soft(result?.rows, label).toEqual(rows);
      expect.soft(result?.alignments, label).toEqual(headers.map(() => 'default'));
    }
  });

  it('parses alignment: left, center, right', () => {
    const md = `| Left | Center | Right |
| :--- | :---: | ---: |
| a | b | c |`;
    const result = parseMarkdownTable(md);
    expect(result!.alignments).toEqual(['left', 'center', 'right']);
  });

  it('returns null without a valid separator row', () => {
    expect.soft(parseMarkdownTable('| A | B |'), 'single line').toBeNull();
    expect.soft(parseMarkdownTable(`| A | B |\n| not a separator | here |\n| 1 | 2 |`), 'invalid separator').toBeNull();
  });
});

// ── parseCells ──

describe('parseCells', () => {
  it('splits on unescaped pipes and trims', () => {
    expect.soft(parseCells('|  A  |  B  | C |')).toEqual(['A', 'B', 'C']);
    expect.soft(parseCells('| a \\| b | c |')).toEqual(['a \\| b', 'c']);
  });
});

// ── Inline markdown rendering ──

describe('renderInlineMarkdown', () => {
  it('renders formatting, escapes HTML, and unescapes pipes', () => {
    for (const [md, html] of [
      ['**b** *i* ~~s~~ `c`', '<strong>b</strong> <em>i</em> <s>s</s> <code class="cm-novelist-table-code">c</code>'],
      ['**粗体**', '<strong>粗体</strong>'],
      ['<script>', '&lt;script&gt;'],
      ['a \\| b', 'a | b'],
    ]) {
      expect.soft(renderInlineMarkdown(md), md).toBe(html);
    }
  });
});

// ── DOM → markdown serialization ──

function cell(html: string): HTMLElement {
  const el = document.createElement('td');
  el.innerHTML = html;
  return el;
}

describe('cellDomToMarkdown', () => {
  it('serializes edited cell DOM back to single-line markdown', () => {
    for (const [html, md] of [
      ['hello world', 'hello world'],
      ['<strong>b</strong>', '**b**'],
      ['<em>i</em>', '*i*'],
      ['<s>s</s>', '~~s~~'],
      ['<code>c</code>', '`c`'],
      // <b>/<i>/<del> aliases
      ['<b>x</b> <i>y</i> <del>z</del>', '**x** *y* ~~z~~'],
      ['<strong>粗体</strong>文本', '**粗体**文本'],
      // literal pipes are escaped
      ['a | b', 'a \\| b'],
      // <br> and newlines collapse into spaces
      ['a<br>b', 'a b'],
      // unknown wrapper tags are dropped, their text kept
      ['<span style="color:red">kept</span>', 'kept'],
    ]) {
      expect.soft(cellDomToMarkdown(cell(html)), html).toBe(md);
    }
  });
});

// ── Compact serialization ──

describe('serializeTable', () => {
  const base: ParsedTable = {
    headers: ['A', 'B'],
    alignments: ['default', 'default'],
    rows: [['1', '2'], ['3', '4']],
  };

  it('emits compact single-space-padded GFM', () => {
    expect(serializeTable(base)).toBe(
      `| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |`
    );
  });

  it('emits alignment tokens in the separator row', () => {
    const t: ParsedTable = { ...base, alignments: ['left', 'center'] };
    expect(serializeTable(t)).toContain('| :--- | :---: |');
  });

  it('pads short rows to the header column count', () => {
    const t: ParsedTable = { ...base, rows: [['1']] };
    expect(serializeTable(t)).toBe(`| A | B |\n| --- | --- |\n| 1 |  |`);
  });

  it('round-trips parse → serialize for a default table', () => {
    const src = `| A | B |\n| --- | --- |\n| 1 | 2 |`;
    expect(serializeTable(parseMarkdownTable(src)!)).toBe(src);
  });
});

// ── Structural model mutations ──

const grid: ParsedTable = {
  headers: ['A', 'B'],
  alignments: ['default', 'default'],
  rows: [['1', '2'], ['3', '4']],
};

describe('insertRow / deleteRow', () => {
  it('inserts an empty row at an index or at the end', () => {
    expect.soft(insertRow(grid, 1).rows).toEqual([['1', '2'], ['', ''], ['3', '4']]);
    expect.soft(insertRow(grid, grid.rows.length).rows).toEqual([['1', '2'], ['3', '4'], ['', '']]);
  });

  it('deletes a row', () => {
    const t = deleteRow(grid, 0);
    expect(t.rows).toEqual([['3', '4']]);
  });

  it('ignores out-of-range deletes', () => {
    expect(deleteRow(grid, 9).rows).toEqual(grid.rows);
  });
});

describe('insertColumn / deleteColumn', () => {
  it('inserts an empty column with default alignment', () => {
    const t = insertColumn(grid, 1);
    expect(t.headers).toEqual(['A', '', 'B']);
    expect(t.alignments).toEqual(['default', 'default', 'default']);
    expect(t.rows[0]).toEqual(['1', '', '2']);
  });

  it('deletes a column across header/alignments/rows', () => {
    const t = deleteColumn(grid, 0);
    expect(t.headers).toEqual(['B']);
    expect(t.rows).toEqual([['2'], ['4']]);
  });

  it('refuses to delete the last remaining column', () => {
    const one: ParsedTable = { headers: ['A'], alignments: ['default'], rows: [['1']] };
    expect(deleteColumn(one, 0)).toEqual(one);
  });
});

describe('setAlignment', () => {
  it('sets a column alignment', () => {
    expect(setAlignment(grid, 1, 'right').alignments).toEqual(['default', 'right']);
  });

  it('ignores out-of-range columns', () => {
    expect(setAlignment(grid, 5, 'center').alignments).toEqual(grid.alignments);
  });
});
