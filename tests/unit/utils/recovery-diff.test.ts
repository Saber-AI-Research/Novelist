import { describe, it, expect } from 'vitest';
import { buildRecoveryDiff } from '$lib/utils/recovery-diff';

describe('[precision] buildRecoveryDiff', () => {
  it('returns empty hunks when normalized contents are identical', () => {
    const base = '第一章\r\n\r\n天色渐晚，风吹过巷口。';
    const draft = '第一章\n\n天色渐晚，风吹过巷口。';

    expect(buildRecoveryDiff(base, draft)).toEqual({
      hunks: [],
      addedLines: 0,
      removedLines: 0,
    });
  });

  it('trims unchanged prefix/suffix into a focused hunk with ±2 context lines and CJK inline spans', () => {
    const base = [
      '第一段：黎明微光。',
      '第二段：众人出发。',
      '第三段：山路崎岖。',
      '第四段：他抬头望向远方的灰暗山脊。',
      '第五段：风声渐息。',
      '第六段：夜色落定。',
      '第七段：一切归于平静。',
    ].join('\n');

    const draft = [
      '第一段：黎明微光。',
      '第二段：众人出发。',
      '第三段：山路崎岖。',
      '第四段：他抬头望向远方的金色雪峰。',
      '第五段：风声渐息。',
      '第六段：夜色落定。',
      '第七段：一切归于平静。',
    ].join('\n');

    const result = buildRecoveryDiff(base, draft);
    expect(result.addedLines).toBe(1);
    expect(result.removedLines).toBe(1);
    expect(result.hunks).toHaveLength(1);

    const hunk = result.hunks[0];
    expect(hunk.oldStart).toBe(2);
    expect(hunk.oldCount).toBe(5);
    expect(hunk.newStart).toBe(2);
    expect(hunk.newCount).toBe(5);

    expect(hunk.rows.map((r) => [r.kind, r.oldLine, r.newLine])).toEqual([
      ['context', 2, 2],
      ['context', 3, 3],
      ['removed', 4, null],
      ['added', null, 4],
      ['context', 5, 5],
      ['context', 6, 6],
    ]);

    const removedRow = hunk.rows[2];
    const addedRow = hunk.rows[3];
    expect(removedRow.spans).toEqual([
      { kind: 'same', text: '第四段：他抬头望向远方的' },
      { kind: 'removed', text: '灰暗山脊' },
      { kind: 'same', text: '。' },
    ]);
    expect(addedRow.spans).toEqual([
      { kind: 'same', text: '第四段：他抬头望向远方的' },
      { kind: 'added', text: '金色雪峰' },
      { kind: 'same', text: '。' },
    ]);
  });

  it('handles pure insertion and pure deletion at file boundaries', () => {
    const inserted = buildRecoveryDiff('', '新增首行\n新增次行');
    expect(inserted).toEqual({
      addedLines: 2,
      removedLines: 0,
      hunks: [
        {
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 2,
          rows: [
            { kind: 'added', oldLine: null, newLine: 1, text: '新增首行' },
            { kind: 'added', oldLine: null, newLine: 2, text: '新增次行' },
          ],
        },
      ],
    });

    const deleted = buildRecoveryDiff('首行\n次行', '首行');
    expect(deleted).toEqual({
      addedLines: 0,
      removedLines: 1,
      hunks: [
        {
          oldStart: 1,
          oldCount: 2,
          newStart: 1,
          newCount: 1,
          rows: [
            { kind: 'context', oldLine: 1, newLine: 1, text: '首行' },
            { kind: 'removed', oldLine: 2, newLine: null, text: '次行' },
          ],
        },
      ],
    });
  });
});
