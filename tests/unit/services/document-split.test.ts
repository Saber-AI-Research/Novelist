import { Text } from '@codemirror/state';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ mkdir: vi.fn(), create: vi.fn() }));
vi.mock('$lib/ipc/commands', () => ({ commands: { createDirectory: mocks.mkdir, createFileWithBody: mocks.create } }));
vi.mock('$lib/i18n', () => ({ t: (key: string) => key }));
import { splitDocument } from '$lib/services/document-split';

const source = '# 一\n正文\n# 二\n中段\n# 三\n末尾';
beforeEach(() => {
  vi.resetAllMocks();
  mocks.mkdir.mockResolvedValue({ status: 'ok', data: '/p/小说-chunks 2' });
  mocks.create.mockImplementation(async (dir, name) => ({ status: 'ok', data: `${dir}/${name}` }));
});

describe('[regression] chapter split publication', () => {
  it('uses actual allocated paths, complete bodies and the source snapshot', async () => {
    mocks.create.mockResolvedValueOnce({ status: 'ok', data: '/p/小说-chunks 2/part-001 2.md' });
    const result = await splitDocument('/p', '小说.md', Text.of(source.split('\n')));
    expect(result.error).toBeNull();
    expect(result.directory).toBe('/p/小说-chunks 2');
    expect(result.files[0]).toBe('/p/小说-chunks 2/part-001 2.md');
    expect(mocks.create.mock.calls.map(([, , body]) => body).join('')).toBe(source);
    expect(result.files).toHaveLength(3);
  });

  it('stops at the first write failure and reports exactly the retained files', async () => {
    mocks.create.mockResolvedValueOnce({ status: 'ok', data: '/p/小说-chunks 2/part-001.md' });
    mocks.create.mockResolvedValueOnce({ status: 'error', error: 'Disk full' });
    const result = await splitDocument('/p', '小说.md', Text.of(source.split('\n')));
    expect(result.error).toBe('Disk full');
    expect(result.files).toEqual(['/p/小说-chunks 2/part-001.md']);
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('does not attempt publication after a directory failure or an empty source', async () => {
    mocks.mkdir.mockResolvedValueOnce({ status: 'error', error: 'Permission denied' });
    expect((await splitDocument('/p', '小说.md', Text.of(['body']))).error).toBe('Permission denied');
    expect(mocks.create).not.toHaveBeenCalled();
    mocks.mkdir.mockClear();
    expect((await splitDocument('/p', '小说.md', Text.empty)).error).toBe('editor.splitEmpty');
    expect(mocks.mkdir).not.toHaveBeenCalled();
  });
});
