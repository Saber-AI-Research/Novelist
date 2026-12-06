import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * [contract] templatesStore — thin reactive mirror over the Rust
 * `template_files` IPC commands. Every mutation revalidates via `refresh()`,
 * increments `revision`, and throws on IPC error so callers can surface a
 * toast. `bundled()` / `project()` partition by source.
 */

vi.mock('$lib/ipc/commands', () => ({
  commands: {
    listTemplateFiles: vi.fn(),
    readTemplateFile: vi.fn(),
    writeTemplateFile: vi.fn(),
    renameTemplateFile: vi.fn(),
    deleteTemplateFile: vi.fn(),
    duplicateBundledTemplate: vi.fn(),
  },
}));

import { templatesStore } from '$lib/stores/templates.svelte';
import { commands } from '$lib/ipc/commands';

function mkSummary(id: string, source: 'bundled' | 'project'): any {
  return {
    id,
    name: id,
    description: null,
    source,
    mode: 'new-file',
    default_filename: null,
  };
}

function resetStore() {
  templatesStore.summaries = [];
  templatesStore.loading = false;
  templatesStore.error = null;
  templatesStore.revision = 0;
}

describe('[contract] templatesStore.refresh', () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it('populates summaries on success and clears any prior error', async () => {
    templatesStore.error = 'prior error';
    const rows = [mkSummary('greeting', 'bundled'), mkSummary('my-chapter', 'project')];
    (commands.listTemplateFiles as any).mockResolvedValue({ status: 'ok', data: rows });

    await templatesStore.refresh('/proj');

    expect(templatesStore.summaries).toEqual(rows);
    expect(templatesStore.error).toBeNull();
    expect(templatesStore.loading).toBe(false);
    expect(commands.listTemplateFiles).toHaveBeenCalledWith('/proj');

    // passes through a null projectDir (global/scratch mode)
    resetStore();
    vi.clearAllMocks();
    (commands.listTemplateFiles as any).mockResolvedValue({ status: 'ok', data: [] });

    await templatesStore.refresh(null);

    expect(commands.listTemplateFiles).toHaveBeenCalledWith(null);
  });

  it('captures IPC errors and throws into `error` without throwing', async () => {
    const failures: Array<[string, () => void, string]> = [
      ['IPC error result', () => (commands.listTemplateFiles as any).mockResolvedValue({
        status: 'error',
        error: 'IO failure',
      }), 'IO failure'],
      // a thrown Error is captured via its `.message` property
      ['thrown Error', () => (commands.listTemplateFiles as any).mockRejectedValue(new Error('network down')), 'network down'],
      // a non-Error throw falls back to String()
      ['non-Error throw', () => (commands.listTemplateFiles as any).mockRejectedValue('literal string'), 'literal string'],
    ];
    for (const [label, fail, message] of failures) {
      resetStore();
      vi.clearAllMocks();
      fail();

      await templatesStore.refresh('/proj');

      expect.soft(templatesStore.error, label).toBe(message);
      expect.soft(templatesStore.summaries, label).toEqual([]);
      expect.soft(templatesStore.loading, label).toBe(false);
    }
  });
});

describe('[contract] templatesStore partitioning', () => {
  beforeEach(resetStore);

  it('bundled() / project() filter by source', () => {
    templatesStore.summaries = [
      mkSummary('b1', 'bundled'),
      mkSummary('p1', 'project'),
      mkSummary('b2', 'bundled'),
    ];
    expect(templatesStore.bundled().map(s => s.id)).toEqual(['b1', 'b2']);

    templatesStore.summaries = [
      mkSummary('b1', 'bundled'),
      mkSummary('p1', 'project'),
      mkSummary('p2', 'project'),
    ];
    expect(templatesStore.project().map(s => s.id)).toEqual(['p1', 'p2']);
  });

});

describe('[contract] templatesStore.read', () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  it('returns the template body on success', async () => {
    (commands.readTemplateFile as any).mockResolvedValue({
      status: 'ok',
      data: { body: '# Hello', frontmatter: {} },
    });

    const body = await templatesStore.read('bundled', 'greeting', '/proj');

    expect(body).toEqual({ body: '# Hello', frontmatter: {} });
    expect(commands.readTemplateFile).toHaveBeenCalledWith('bundled', 'greeting', '/proj');
  });

  it('throws when IPC reports error', async () => {
    (commands.readTemplateFile as any).mockResolvedValue({
      status: 'error',
      error: 'not found',
    });

    await expect(templatesStore.read('bundled', 'ghost', '/proj')).rejects.toThrow('not found');
  });
});

describe('[contract] templatesStore mutations bump revision + trigger refresh', () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
    (commands.listTemplateFiles as any).mockResolvedValue({ status: 'ok', data: [] });
  });

  function resetMutationMocks() {
    resetStore();
    vi.clearAllMocks();
    (commands.listTemplateFiles as any).mockResolvedValue({ status: 'ok', data: [] });
  }

  it('create / rename / remove / duplicateBundled bump revision, refresh, and return the IPC result', async () => {
    const created = mkSummary('new-tpl', 'project');
    const renamed = mkSummary('new-id', 'project');
    const dup = mkSummary('chapter-copy', 'project');
    const rows: Array<[string, any, unknown, () => Promise<unknown>, unknown[]]> = [
      ['create()', commands.writeTemplateFile, created, () => templatesStore.create(
        '/proj',
        'new-tpl',
        { name: 'New', mode: 'insert', description: null, defaultFilename: null },
        '# body',
      ), ['/proj', 'new-tpl', { name: 'New', mode: 'insert', description: null, defaultFilename: null }, '# body']],
      ['rename()', commands.renameTemplateFile, renamed, () => templatesStore.rename('/proj', 'old-id', 'new-id'),
        ['/proj', 'old-id', 'new-id']],
      ['remove()', commands.deleteTemplateFile, null, () => templatesStore.remove('/proj', 'tpl-a'), ['/proj', 'tpl-a']],
      ['duplicateBundled()', commands.duplicateBundledTemplate, dup,
        () => templatesStore.duplicateBundled('/proj', 'chapter', null), ['/proj', 'chapter', null]],
    ];
    for (const [label, ipc, data, call, args] of rows) {
      resetMutationMocks();
      ipc.mockResolvedValue({ status: 'ok', data });

      const result = await call();

      if (data !== null) expect.soft(result, label).toEqual(data);
      expect.soft(templatesStore.revision, label).toBe(1);
      expect.soft(ipc, label).toHaveBeenCalledWith(...args);
      expect.soft(commands.listTemplateFiles, label).toHaveBeenCalledWith('/proj');
    }
  });

  it('create / rename / remove / duplicateBundled throw on IPC error without bumping revision or refreshing', async () => {
    const rows: Array<[string, any, string, () => Promise<unknown>]> = [
      ['create()', commands.writeTemplateFile, 'duplicate id', () => templatesStore.create(
        '/proj',
        'dup',
        { name: 'X', mode: 'insert', description: null, defaultFilename: null },
        'body',
      )],
      ['rename()', commands.renameTemplateFile, 'collision', () => templatesStore.rename('/proj', 'a', 'b')],
      ['remove()', commands.deleteTemplateFile, 'locked', () => templatesStore.remove('/proj', 'tpl-a')],
      ['duplicateBundled()', commands.duplicateBundledTemplate, 'unknown bundled id',
        () => templatesStore.duplicateBundled('/proj', 'nope', 'copy')],
    ];
    for (const [label, ipc, error, call] of rows) {
      resetMutationMocks();
      ipc.mockResolvedValue({ status: 'error', error });

      await expect.soft(call(), label).rejects.toThrow(error);
      expect.soft(templatesStore.revision, label).toBe(0);
      expect.soft(commands.listTemplateFiles, label).not.toHaveBeenCalled();
    }
  });
});
