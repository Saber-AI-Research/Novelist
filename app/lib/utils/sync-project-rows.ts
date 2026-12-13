/**
 * Rows of the Sync settings project list: remote projects from the WebDAV
 * account merged with local projects that do not sync with it, so the sync
 * state of every project is visible in one sortable, filterable list.
 */
import type { CloudProject, LocalSyncProject } from '$lib/ipc/commands';
import { compareDisplayNames } from './file-sort';
import { filterByName } from './project-browser';

/**
 * - `synced`: linked to this account (on the server, or waiting for its first upload)
 * - `local`: on this device only; nothing links it automatically
 * - `remote`: on the server only; can be downloaded
 */
export type SyncRowStatus = 'synced' | 'local' | 'remote';
export type SyncStatusFilter = 'all' | SyncRowStatus;
export type SyncRowSort = 'name' | 'modified' | 'status';

export const SYNC_STATUS_FILTERS: readonly SyncStatusFilter[] = ['all', 'synced', 'local', 'remote'];
export const SYNC_ROW_SORTS: readonly SyncRowSort[] = ['name', 'modified', 'status'];
export const SYNC_PAGE_SIZE = 10;

export interface SyncProjectRow {
  key: string;
  name: string;
  folderName: null;
  status: SyncRowStatus;
  modifiedAt: number | null;
  /** Local copy to open. */
  localPath: string | null;
  /** Remote project to download (remote-only rows). */
  remote: CloudProject | null;
  /** Linked to the account but never uploaded yet. */
  pendingUpload: boolean;
}

export function buildSyncRows(
  remote: readonly CloudProject[],
  local: readonly LocalSyncProject[],
  remoteLabel: (project: CloudProject) => string,
): SyncProjectRow[] {
  const rows: SyncProjectRow[] = remote.map((project) => ({
    key: `remote:${project.project_id}`,
    name: remoteLabel(project),
    folderName: null,
    status: project.local_project_dir ? 'synced' : 'remote',
    modifiedAt: project.modified_at,
    localPath: project.local_project_dir,
    remote: project,
    pendingUpload: false,
  }));
  for (const project of local) {
    rows.push({
      key: `local:${project.path}`,
      name: project.name,
      folderName: null,
      status: project.linked ? 'synced' : 'local',
      modifiedAt: project.modified_at,
      localPath: project.path,
      remote: null,
      pendingUpload: project.linked,
    });
  }
  return rows;
}

export function countSyncRows(rows: readonly SyncProjectRow[]): Record<SyncStatusFilter, number> {
  const counts: Record<SyncStatusFilter, number> = { all: rows.length, synced: 0, local: 0, remote: 0 };
  for (const row of rows) counts[row.status] += 1;
  return counts;
}

export function filterSyncRows(
  rows: readonly SyncProjectRow[],
  status: SyncStatusFilter,
  query = '',
): SyncProjectRow[] {
  const byStatus = status === 'all' ? rows : rows.filter((row) => row.status === status);
  return filterByName(byStatus, query);
}

const STATUS_ORDER: Record<SyncRowStatus, number> = { synced: 0, local: 1, remote: 2 };

function byName(a: SyncProjectRow, b: SyncProjectRow): number {
  return compareDisplayNames(a.name, b.name) || a.key.localeCompare(b.key);
}

export function sortSyncRows(rows: readonly SyncProjectRow[], sort: SyncRowSort): SyncProjectRow[] {
  const sorted = [...rows];
  switch (sort) {
    case 'name':
      return sorted.sort(byName);
    case 'modified':
      return sorted.sort((a, b) => {
        if (a.modifiedAt !== b.modifiedAt) {
          if (a.modifiedAt === null) return 1;
          if (b.modifiedAt === null) return -1;
          return b.modifiedAt - a.modifiedAt;
        }
        return byName(a, b);
      });
    case 'status':
      return sorted.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || byName(a, b));
  }
}
