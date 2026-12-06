import { describe, expect, it } from 'vitest';
import type { FolderProject, RecentProject } from '$lib/ipc/commands';
import {
  clampPage,
  filterByName,
  mergeBrowsableProjects,
  pageCountFor,
  paginate,
  projectPathKey,
  sortBrowsableProjects,
} from '$lib/utils/project-browser';
import { compareDisplayNames } from '$lib/utils/file-sort';
import { shortenHomePath } from '$lib/utils/path';

const W = '/Users/writer/Documents/Writing';

function folder(name: string, modified: number | null, extra: Partial<FolderProject> = {}): FolderProject {
  return { path: `${W}/${name}`, name, folder_name: name, is_project: true, modified_at: modified, ...extra };
}

function recent(path: string, name: string, lastOpened: string, pinned = false): RecentProject {
  return { path, name, last_opened: lastOpened, pinned, sort_order: null };
}

describe('[contract] mergeBrowsableProjects', () => {
  it('merges recents into folder entries by path and keeps recents outside the folder', () => {
    const merged = mergeBrowsableProjects(
      [folder('夜奔', 1000), folder('archive', 2000, { is_project: false })],
      [
        recent(`${W}/夜奔/`, '夜奔', '2026-11-01T10:00:00Z', true),
        recent('/Volumes/USB/短篇', '短篇', '2026-10-01T10:00:00Z'),
        recent(`${W}/archive`, 'archive', 'not a date'),
      ],
    );
    expect(merged).toHaveLength(3);
    const night = merged.find((p) => p.name === '夜奔')!;
    expect(night).toMatchObject({ inFolder: true, pinned: true, modifiedAt: 1000, lastOpened: Date.parse('2026-11-01T10:00:00Z') });
    const usb = merged.find((p) => p.name === '短篇')!;
    expect(usb).toMatchObject({ inFolder: false, isProject: true, modifiedAt: null });
    // An opened plain folder counts as a project; a bad timestamp is unknown.
    expect(merged.find((p) => p.name === 'archive')).toMatchObject({ isProject: true, lastOpened: null });
  });

  it('records the folder name only when the project name differs', () => {
    const [entry] = mergeBrowsableProjects([folder('yan', 1, { name: '燕归春事晚' })], []);
    expect(entry.folderName).toBe('yan');
    expect(mergeBrowsableProjects([folder('夜奔', 1)], [])[0].folderName).toBeNull();
  });

  it('normalizes trailing separators in path keys', () => {
    expect(projectPathKey('/a/b/')).toBe('/a/b');
    expect(projectPathKey('C:\\Novels\\')).toBe('C:\\Novels');
    expect(projectPathKey('/')).toBe('/');
  });
});

describe('[contract] filterByName', () => {
  const items = [
    { name: '燕归春事晚', folderName: 'yan-gui' },
    { name: 'Ｂｏｏｋ Two', folderName: null },
    { name: '战略级天使', folderName: null },
  ];

  it('is case/width-insensitive, matches CJK substrings and folder names', () => {
    expect(filterByName(items, '春事').map((i) => i.name)).toEqual(['燕归春事晚']);
    expect(filterByName(items, 'BOOK two').map((i) => i.name)).toEqual(['Ｂｏｏｋ Two']);
    expect(filterByName(items, 'YAN').map((i) => i.name)).toEqual(['燕归春事晚']);
    expect(filterByName(items, '天使 战略').map((i) => i.name)).toEqual(['战略级天使']);
  });

  it('returns everything for a blank query and nothing for a miss', () => {
    expect(filterByName(items, '   ')).toHaveLength(3);
    expect(filterByName(items, '不存在')).toEqual([]);
  });
});

describe('[contract] sortBrowsableProjects', () => {
  const merged = mergeBrowsableProjects(
    [folder('第十卷', 3000), folder('第二卷', 1000), folder('Book 10', null), folder('Book 2', 2000)],
    [recent(`${W}/第二卷`, '第二卷', '2026-11-02T00:00:00Z'), recent(`${W}/Book 10`, 'Book 10', '2026-11-03T00:00:00Z')],
  );

  it('sorts names with the sidebar numeric/CJK-aware compare', () => {
    expect(sortBrowsableProjects(merged, 'name').map((p) => p.name)).toEqual(['Book 2', 'Book 10', '第二卷', '第十卷']);
  });

  it('sorts by last modified, unknown times last', () => {
    expect(sortBrowsableProjects(merged, 'modified').map((p) => p.name)).toEqual(['第十卷', 'Book 2', '第二卷', 'Book 10']);
  });

  it('sorts by last opened, then never-opened by folder time', () => {
    expect(sortBrowsableProjects(merged, 'recent').map((p) => p.name)).toEqual(['Book 10', '第二卷', '第十卷', 'Book 2']);
  });

  it('does not mutate its input', () => {
    const before = merged.map((p) => p.path);
    sortBrowsableProjects(merged, 'name');
    expect(merged.map((p) => p.path)).toEqual(before);
  });
});

describe('[contract] paginate', () => {
  const items = Array.from({ length: 17 }, (_, i) => i);

  it('slices pages and reports the position', () => {
    expect(paginate(items, 1, 12)).toEqual({ items: items.slice(0, 12), page: 1, pageCount: 2, total: 17, start: 0 });
    expect(paginate(items, 2, 12)).toMatchObject({ items: [12, 13, 14, 15, 16], page: 2, start: 12 });
  });

  it('clamps out-of-range pages and keeps one page for an empty list', () => {
    expect(paginate(items, 99, 12).page).toBe(2);
    expect(paginate(items, 0, 12).page).toBe(1);
    expect(paginate(items, Number.NaN, 12).page).toBe(1);
    expect(paginate([], 3, 12)).toEqual({ items: [], page: 1, pageCount: 1, total: 0, start: 0 });
  });

  it('computes page counts at the boundaries', () => {
    expect(pageCountFor(12, 12)).toBe(1);
    expect(pageCountFor(13, 12)).toBe(2);
    expect(pageCountFor(0, 12)).toBe(1);
    expect(clampPage(2.7, 5)).toBe(2);
  });
});

describe('[contract] display-name helpers', () => {
  it('compareDisplayNames keeps text after a dot as part of the name', () => {
    expect(compareDisplayNames('Vol. 2', 'Vol. 10')).toBeLessThan(0);
    expect(compareDisplayNames('第二章', '第十章')).toBeLessThan(0);
  });

  it('shortenHomePath abbreviates macOS and Linux homes', () => {
    expect(shortenHomePath('/Users/writer/Documents/Writing')).toBe('~/Documents/Writing');
    expect(shortenHomePath('/home/writer')).toBe('~');
    expect(shortenHomePath('/Volumes/USB')).toBe('/Volumes/USB');
  });
});
