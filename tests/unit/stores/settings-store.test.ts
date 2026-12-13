import { describe, it, expect, beforeEach, vi } from 'vitest';
import { settingsStore } from '$lib/stores/settings.svelte';

/**
 * Unit coverage for settingsStore's new-file directory helpers.
 *
 * `resolveNewFileDir(projectRoot)` implements the precedence used by Cmd+N:
 *   pinned default_dir > live last_used_dir > provided project root.
 *
 * `recordLastUsedDir(dir)` is called after every successful file create and
 * must short-circuit when a pin is present or the recorded value hasn't
 * changed, so it doesn't generate IPC churn during rapid creates.
 */

function seedEffective(partial: Partial<typeof settingsStore.effective.new_file>) {
  settingsStore.effective = {
    view: { sort_mode: 'numeric-asc', show_hidden_files: false, wrap_file_names: false, sidebar_font_size: 14 },
    new_file: {
      template: 'Untitled {N}',
      detect_from_folder: true,
      auto_rename_from_h1: true,
      default_dir: null,
      last_used_dir: null,
      ...partial,
    },
    plugins: { enabled: {} },
    snapshot: { max_count: 100, min_interval_minutes: 60 },
    is_project_scoped: false,
  };
}

type NewFileSeed = Partial<typeof settingsStore.effective.new_file>;

function expectResolved(rows: Array<[string, NewFileSeed, string, string]>) {
  for (const [label, seed, projectRoot, expected] of rows) {
    seedEffective(seed);
    expect.soft(settingsStore.resolveNewFileDir(projectRoot), label).toBe(expected);
  }
}

describe('settingsStore.resolveNewFileDir', () => {
  beforeEach(() => seedEffective({}));

  it('applies pinned default_dir > last_used_dir > project root precedence', () => {
    expectResolved([
      ['nothing set falls back to the project root', {}, '/proj', '/proj'],
      ['last_used_dir beats the project root', { last_used_dir: '/proj/chapters' }, '/proj', '/proj/chapters'],
      [
        'default_dir beats last_used_dir',
        { default_dir: '/proj/pinned', last_used_dir: '/proj/chapters' },
        '/proj',
        '/proj/pinned',
      ],
      // `default_dir: ''` is falsy — the resolver should skip it, not use it
      // (null/undefined-only precedence keeps the empty string as "not set").
      ['empty default_dir is not set', { default_dir: '', last_used_dir: '/proj/chapters' }, '/proj', '/proj/chapters'],
    ]);
  });

  it('only uses directories inside the current project', () => {
    expectResolved([
      ['last_used_dir from another project (global fallback)', { last_used_dir: '/projA/chapters' }, '/projB', '/projB'],
      ['sibling folder sharing the root prefix', { last_used_dir: '/proj-old/chapters' }, '/proj', '/proj'],
      [
        'pinned default_dir outside the project, in-project last_used_dir kept',
        { default_dir: '/projA/pinned', last_used_dir: '/projB/卷一' },
        '/projB',
        '/projB/卷一',
      ],
      ['the project root itself', { last_used_dir: '/proj' }, '/proj', '/proj'],
      ['Windows paths case-insensitively', { default_dir: 'c:\\作品\\章节' }, 'C:\\作品', 'c:\\作品\\章节'],
    ]);
  });
});

describe('settingsStore.recordLastUsedDir', () => {
  beforeEach(() => seedEffective({}));

  it('persists the new directory via writeNewFile', async () => {
    const spy = vi.spyOn(settingsStore, 'writeNewFile').mockResolvedValue();
    await settingsStore.recordLastUsedDir('/proj/chapters');
    expect(spy).toHaveBeenCalledWith({ last_used_dir: '/proj/chapters' });
    spy.mockRestore();
  });

  it('no-ops when the directory is unchanged or a pinned default_dir is set (pin wins over recency)', async () => {
    for (const [label, seed] of [
      ['directory equals the current last_used_dir', { last_used_dir: '/proj/chapters' }],
      ['pinned default_dir is set', { default_dir: '/proj/pinned' }],
    ] as const) {
      seedEffective(seed);
      const spy = vi.spyOn(settingsStore, 'writeNewFile').mockResolvedValue();
      await settingsStore.recordLastUsedDir('/proj/chapters');
      expect.soft(spy, label).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe('settingsStore.setDefaultDir', () => {
  beforeEach(() => seedEffective({}));

  it('writes or clears the pin via writeNewFile', async () => {
    for (const dir of ['/proj/fixed', null]) {
      seedEffective({});
      const spy = vi.spyOn(settingsStore, 'writeNewFile').mockResolvedValue();
      await settingsStore.setDefaultDir(dir);
      expect.soft(spy, String(dir)).toHaveBeenCalledWith({ default_dir: dir });
      spy.mockRestore();
    }
  });
});
