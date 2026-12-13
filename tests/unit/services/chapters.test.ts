import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSafeProjectRelativePath, openProjectChapter } from '$lib/services/chapters';
import { isOpenablePath, isStructuredFile } from '$lib/utils/file-types';

const ctx = vi.hoisted(() => ({
  project: { dirPath: '/project', generation: 1 },
  tab: { id: 'chapter', version: 1, filePath: '/project/1.litstudy' },
  readFile: vi.fn(), registerOpenFile: vi.fn(), open: vi.fn(),
}));

vi.mock('$lib/ipc/commands', () => ({ commands: { readFile: ctx.readFile, registerOpenFile: ctx.registerOpenFile } }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: ctx.project }));
vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: { getPaneActiveTab: () => ctx.tab, openTabInPane: ctx.open, activePaneId: 'pane-1' },
}));

describe('Built-in file types', () => {
  it('routes every structured file without loading an extension', () => {
    for (const ext of ['canvas', 'KANBAN', 'litstudy', 'NovTrans']) {
      expect(isOpenablePath('分卷/第一章.' + ext)).toBe(true);
      expect(isStructuredFile('分卷/第一章.' + ext)).toBe(true);
    }
    expect(isOpenablePath('稿件.md')).toBe(true);
    expect(isStructuredFile('目录.canvas/稿件.md')).toBe(false);
    expect(isOpenablePath('第一章.novtrans.exe')).toBe(false);
  });

  it('confines project-relative navigation', () => {
    expect(normalizeSafeProjectRelativePath('01 卷/0002 第二章.litstudy'))
      .toBe('01 卷/0002 第二章.litstudy');
    expect(normalizeSafeProjectRelativePath('01 卷\\0002 第二章.litstudy'))
      .toBe('01 卷/0002 第二章.litstudy');
    expect(normalizeSafeProjectRelativePath('../outside')).toBeNull();
    expect(normalizeSafeProjectRelativePath('/absolute')).toBeNull();
    expect(normalizeSafeProjectRelativePath('C:\\outside')).toBeNull();
  });
});

describe('Chapter navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ctx.readFile.mockResolvedValue({ status: 'ok', data: 'next chapter' });
  });

  it('opens only a project-relative chapter in its originating pane', async () => {
    await openProjectChapter('../outside.litstudy');
    await openProjectChapter('notes.md');
    expect(ctx.readFile).not.toHaveBeenCalled();
    await openProjectChapter('卷一/2.litstudy', 'pane-2');
    expect(ctx.open).toHaveBeenCalledWith('pane-2', '/project/卷一/2.litstudy', 'next chapter');
    expect(ctx.registerOpenFile).toHaveBeenCalledWith('/project/卷一/2.litstudy');
  });

  it.each(['project', 'tab', 'reload', 'rename'])('drops a late read on a %s change', async change => {
    const pending = openProjectChapter('2.litstudy');
    if (change === 'project') ctx.project.generation++;
    if (change === 'tab') ctx.tab = { ...ctx.tab, id: 'another' };
    if (change === 'reload') ctx.tab.version++;
    if (change === 'rename') ctx.tab.filePath = '/project/renamed.litstudy';
    await pending;
    expect(ctx.open).not.toHaveBeenCalled();
    expect(ctx.registerOpenFile).not.toHaveBeenCalled();
  });
});
