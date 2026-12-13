import { describe, it, expect } from 'vitest';
import { collectExportFiles, type ExportFileSource } from '$lib/utils/export-files';

const md = (name: string, path: string): ExportFileSource => ({ is_dir: false, name, path });

describe('[precision] collectExportFiles', () => {
  const projectFiles: ExportFileSource[] = [
    md('ch1.md', '/proj/ch1.md'),
    md('ch2.markdown', '/proj/ch2.markdown'),
    md('notes.txt', '/proj/notes.txt'),
    { is_dir: true, name: 'drafts', path: '/proj/drafts' },
  ];

  it('project mode: collects all markdown files, skipping dirs and non-markdown', () => {
    const files = collectExportFiles('/proj', projectFiles, { filePath: '/proj/ch1.md' });
    expect(files).toEqual(['/proj/ch1.md', '/proj/ch2.markdown']);
  });

  it('project mode: recursively collects nested chapters in numeric order', () => {
    const tree: ExportFileSource[] = [
      md('第十章.md', '/proj/第十章.md'),
      {
        is_dir: true,
        name: '卷一',
        path: '/proj/卷一',
        children: [
          md('第二章.md', '/proj/卷一/第二章.md'),
          md('第一章.md', '/proj/卷一/第一章.md'),
        ],
      },
      md('第二章.md', '/proj/第二章.md'),
    ];

    expect(collectExportFiles('/proj', tree, null)).toEqual([
      '/proj/卷一/第一章.md',
      '/proj/卷一/第二章.md',
      '/proj/第二章.md',
      '/proj/第十章.md',
    ]);
  });

  it('standalone mode: exports only the active tab file (this is the bug fix)', () => {
    // No project dir; single-file mode clears the project list, and a populated
    // list must be ignored as well.
    for (const [label, files] of [
      ['empty project list', []],
      ['populated project list', projectFiles],
    ] as const) {
      expect.soft(collectExportFiles(null, [...files], { filePath: '/home/me/story.md' }), label).toEqual([
        '/home/me/story.md',
      ]);
    }
  });

  it('standalone mode: empty without a saved active file', () => {
    for (const [label, activeTab] of [
      // scratch (never-saved) files are excluded
      ['scratch file', { filePath: '/tmp/novelist_scratch_1700000000000.md' }],
      ['no active tab (null)', null],
      ['no active tab (undefined)', undefined],
      ['active tab without a path', { filePath: '' }],
    ] as const) {
      expect.soft(collectExportFiles(null, [], activeTab), label).toEqual([]);
    }
  });
});
