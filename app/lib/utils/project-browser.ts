/**
 * Pure helpers for browsing many projects: the Welcome screen's "All
 * projects" view and the Sync settings project list. Filtering, sorting and
 * paging all happen on plain arrays so they stay testable without the UI.
 */
import type { FolderProject, RecentProject } from '$lib/ipc/commands';
import { compareDisplayNames } from './file-sort';

/** Welcome "All projects" page size. */
export const PROJECT_PAGE_SIZE = 12;

export type ProjectBrowseSort = 'recent' | 'name' | 'modified';
export const PROJECT_BROWSE_SORTS: readonly ProjectBrowseSort[] = ['recent', 'name', 'modified'];

export interface BrowsableProject {
  path: string;
  /** Project name (`project.toml`), else the folder name. */
  name: string;
  /** Folder name when it differs from `name`; searched too. */
  folderName: string | null;
  /** Holds `.novelist/`; `false` for a plain folder in the projects folder. */
  isProject: boolean;
  /** Unix epoch ms of the folder's last change, when known. */
  modifiedAt: number | null;
  /** Unix epoch ms of the last open (recent list), when known. */
  lastOpened: number | null;
  /** Listed in the projects folder. */
  inFolder: boolean;
  pinned: boolean;
}

/** One spelling per folder: `/a/b/` and `/a/b` are the same project. */
export function projectPathKey(path: string): string {
  return path.length > 1 ? path.replace(/[\\/]+$/, '') : path;
}

function epoch(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

/**
 * Projects-folder entries plus every recent project (recents outside the
 * folder are kept so nothing the user opened before disappears).
 */
export function mergeBrowsableProjects(
  folder: readonly FolderProject[],
  recent: readonly RecentProject[],
): BrowsableProject[] {
  const byPath = new Map<string, BrowsableProject>();
  for (const entry of folder) {
    byPath.set(projectPathKey(entry.path), {
      path: entry.path,
      name: entry.name,
      folderName: entry.folder_name !== entry.name ? entry.folder_name : null,
      isProject: entry.is_project,
      modifiedAt: entry.modified_at,
      lastOpened: null,
      inFolder: true,
      pinned: false,
    });
  }
  for (const entry of recent) {
    const key = projectPathKey(entry.path);
    const existing = byPath.get(key);
    const lastOpened = epoch(entry.last_opened);
    if (existing) {
      existing.lastOpened = lastOpened;
      existing.pinned = entry.pinned ?? false;
      // An opened folder is a project even before its first `.novelist/` write.
      existing.isProject = true;
    } else {
      byPath.set(key, {
        path: entry.path,
        name: entry.name,
        folderName: null,
        isProject: true,
        modifiedAt: null,
        lastOpened,
        inFolder: false,
        pinned: entry.pinned ?? false,
      });
    }
  }
  return [...byPath.values()];
}

/** Case-, width- and composition-insensitive form for name search (CJK-safe). */
export function normalizeSearch(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().trim();
}

/** Every whitespace-separated term must appear in the name or folder name. */
export function filterByName<T extends { name: string; folderName?: string | null }>(
  items: readonly T[],
  query: string,
): T[] {
  const terms = normalizeSearch(query).split(/\s+/u).filter(Boolean);
  if (terms.length === 0) return [...items];
  return items.filter((item) => {
    const haystack = normalizeSearch(`${item.name}\n${item.folderName ?? ''}`);
    return terms.every((term) => haystack.includes(term));
  });
}

/** Descending by `value`; unknown values last. */
function newestFirst(a: number | null, b: number | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function byName(a: BrowsableProject, b: BrowsableProject): number {
  return compareDisplayNames(a.name, b.name) || a.path.localeCompare(b.path);
}

export function sortBrowsableProjects(
  items: readonly BrowsableProject[],
  sort: ProjectBrowseSort,
): BrowsableProject[] {
  const sorted = [...items];
  switch (sort) {
    case 'name':
      return sorted.sort(byName);
    case 'modified':
      return sorted.sort((a, b) => newestFirst(a.modifiedAt, b.modifiedAt) || byName(a, b));
    case 'recent':
      // Never-opened projects fall back to their folder time, after opened ones.
      return sorted.sort((a, b) => newestFirst(a.lastOpened, b.lastOpened)
        || newestFirst(a.modifiedAt, b.modifiedAt)
        || byName(a, b));
  }
}

export interface PageSlice<T> {
  items: T[];
  /** 1-based, clamped into `[1, pageCount]`. */
  page: number;
  /** At least 1, so an empty list still reads "page 1 of 1". */
  pageCount: number;
  total: number;
  /** 0-based index of `items[0]` in the full list. */
  start: number;
}

export function pageCountFor(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / Math.max(1, pageSize)));
}

export function clampPage(page: number, pageCount: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.min(Math.max(1, Math.trunc(page)), Math.max(1, pageCount));
}

export function paginate<T>(items: readonly T[], page: number, pageSize: number): PageSlice<T> {
  const size = Math.max(1, Math.trunc(pageSize));
  const pageCount = pageCountFor(items.length, size);
  const current = clampPage(page, pageCount);
  const start = (current - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: current,
    pageCount,
    total: items.length,
    start,
  };
}
