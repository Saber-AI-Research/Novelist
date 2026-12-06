import { describe, expect, it } from 'vitest';
import type { CloudProject, LocalSyncProject } from '$lib/ipc/commands';
import { buildSyncRows, countSyncRows, filterSyncRows, sortSyncRows } from '$lib/utils/sync-project-rows';

const remote = (id: string, name: string | null, local: string | null, modified: number | null): CloudProject => ({
  project_id: id.padEnd(64, '0'),
  name,
  local_project_dir: local,
  modified_at: modified,
});
const local = (name: string, linked: boolean, modified: number | null): LocalSyncProject => ({
  path: `/w/${name}`,
  name,
  linked,
  modified_at: modified,
});

const rows = buildSyncRows(
  [remote('a', '第十章', '/w/第十章', 500), remote('b', null, null, 900), remote('c', '第二章', null, null)],
  [local('本地稿', false, 700), local('待上传', true, 100)],
  (project) => project.name ?? `Untitled (${project.project_id.slice(0, 4)})`,
);

describe('[contract] buildSyncRows', () => {
  it('classifies linked, local-only, remote-only and pending projects', () => {
    expect(rows.map((row) => [row.name, row.status, row.pendingUpload])).toEqual([
      ['第十章', 'synced', false],
      ['Untitled (b000)', 'remote', false],
      ['第二章', 'remote', false],
      ['本地稿', 'local', false],
      ['待上传', 'synced', true],
    ]);
    expect(rows[3]).toMatchObject({ localPath: '/w/本地稿', remote: null });
    expect(rows[1].localPath).toBeNull();
  });

  it('counts each status for the filter chips', () => {
    expect(countSyncRows(rows)).toEqual({ all: 5, synced: 2, local: 1, remote: 2 });
  });
});

describe('[contract] filterSyncRows / sortSyncRows', () => {
  it('filters by status and name', () => {
    expect(filterSyncRows(rows, 'local').map((row) => row.name)).toEqual(['本地稿']);
    expect(filterSyncRows(rows, 'remote', '第').map((row) => row.name)).toEqual(['第二章']);
    expect(filterSyncRows(rows, 'all')).toHaveLength(5);
  });

  it('sorts by name like the sidebar, by last modified, or grouped by status', () => {
    // name: numbered names first, 第二章 before 第十章
    expect.soft(sortSyncRows(rows, 'name').map((row) => row.name), 'name')
      .toEqual(['Untitled (b000)', '第二章', '第十章', '待上传', '本地稿']);
    // modified: unknown times last
    expect.soft(sortSyncRows(rows, 'modified').map((row) => row.name), 'modified')
      .toEqual(['Untitled (b000)', '本地稿', '第十章', '待上传', '第二章']);
    // status: synced, local only, remote only
    expect.soft(sortSyncRows(rows, 'status').map((row) => row.status), 'status')
      .toEqual(['synced', 'synced', 'local', 'remote', 'remote']);
  });
});
