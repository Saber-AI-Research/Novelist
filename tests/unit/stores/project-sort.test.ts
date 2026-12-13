import { describe, it, expect, beforeEach, vi } from 'vitest';
import { projectStore } from '$lib/stores/project.svelte';
import { settingsStore } from '$lib/stores/settings.svelte';

describe('projectStore.sortMode', () => {
  beforeEach(() => {
    localStorage.clear();
    // Reset the unified store — the sortMode getter reads from here.
    settingsStore.effective = {
      view: { sort_mode: 'numeric-asc', show_hidden_files: false, wrap_file_names: false, sidebar_font_size: 14 },
      new_file: {
        template: 'Untitled {N}',
        detect_from_folder: true,
        auto_rename_from_h1: true,
        default_dir: null,
        last_used_dir: null,
      },
      plugins: { enabled: {} },
      snapshot: { max_count: 100, min_interval_minutes: 60 },
      is_project_scoped: false,
    };
  });

  type ViewSettings = typeof settingsStore.effective.view;

  function withView(patch: Partial<ViewSettings>) {
    settingsStore.effective = {
      ...settingsStore.effective,
      view: { sort_mode: 'numeric-asc', show_hidden_files: false, wrap_file_names: false, sidebar_font_size: 14, ...patch },
    };
  }

  it('reads sort_mode from settingsStore, defaulting and coercing unknown values to numeric-asc', () => {
    expect.soft(projectStore.sortMode, 'default').toBe('numeric-asc');
    withView({ sort_mode: 'name-desc' });
    expect.soft(projectStore.sortMode, 'reflects the current settingsStore value').toBe('name-desc');
    // an unknown sort_mode from the backend is coerced to the default
    withView({ sort_mode: 'bogus-mode' });
    expect.soft(projectStore.sortMode, 'unknown backend value').toBe('numeric-asc');
  });

  it('setSortMode routes through settingsStore.writeView', () => {
    const spy = vi.spyOn(settingsStore, 'writeView').mockResolvedValue();
    projectStore.setSortMode('mtime-desc');
    expect(spy).toHaveBeenCalledWith({ sort_mode: 'mtime-desc' });
    spy.mockRestore();
  });

  it('reflects sidebar filename wrapping and font size from settingsStore', () => {
    withView({ wrap_file_names: true });
    expect.soft(projectStore.wrapFileNames, 'wrap_file_names').toBe(true);
    withView({ sidebar_font_size: 16 });
    expect.soft(projectStore.sidebarFontSize, 'sidebar_font_size').toBe(16);
  });
});
