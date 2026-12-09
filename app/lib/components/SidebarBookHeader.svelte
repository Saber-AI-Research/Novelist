<script lang="ts">
  import type { RecentProject } from '$lib/ipc/commands';
  import { projectStore } from '$lib/stores/project.svelte';
  import { fileMetaStore } from '$lib/stores/file-meta.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { bookMetaStore } from '$lib/stores/book-meta.svelte';
  import { platform } from '$lib/stores/platform.svelte';
  import { pathBasename } from '$lib/utils/path';
  import type { SortMode } from '$lib/utils/file-sort';
  import { t } from '$lib/i18n';

  export interface LibraryProjectRow {
    path: string;
    name: string;
  }

  interface Props {
    recentProjects: RecentProject[];
    libraryProjects: LibraryProjectRow[];
    libraryMode: boolean;
    switcherOpen: boolean;
    sortMenuOpen: boolean;
    sortOptions: Array<{ id: SortMode; labelKey: string }>;
    newFileShortcutLabel: string;
    switchProjectShortcutLabel: string;
    onToggleSwitcher: (e: MouseEvent) => void;
    onSwitchToProject: (path: string) => void | Promise<void>;
    onTogglePinProject: (e: Event, project: RecentProject) => void | Promise<void>;
    onRemoveProject: (e: Event, path: string) => void | Promise<void>;
    onStartNewProject: () => void;
    onOpenDirectory: () => void | Promise<void>;
    onToggleSortMenu: (e: MouseEvent) => void;
    onSelectSort: (mode: SortMode) => void;
    onStartCreateFile: () => void | Promise<void>;
    onStartCreateFolder: () => void | Promise<void>;
  }

  let {
    recentProjects,
    libraryProjects,
    libraryMode,
    switcherOpen,
    sortMenuOpen,
    sortOptions,
    newFileShortcutLabel,
    switchProjectShortcutLabel,
    onToggleSwitcher,
    onSwitchToProject,
    onTogglePinProject,
    onRemoveProject,
    onStartNewProject,
    onOpenDirectory,
    onToggleSortMenu,
    onSelectSort,
    onStartCreateFile,
    onStartCreateFolder,
  }: Props = $props();

  let editMetaOpen = $state(false);
  let coverFileInput = $state<HTMLInputElement | null>(null);

  let displayTitle = $derived(bookMetaStore.meta.title.trim() || projectStore.name);
  let seriesEyebrow = $derived(bookMetaStore.meta.series.trim());
  let folderSlug = $derived(projectStore.dirPath ? pathBasename(projectStore.dirPath) : '');
  let displaySubtitle = $derived(bookMetaStore.meta.subtitle.trim());

  function handleCoverPick(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        bookMetaStore.update({ coverDataUrl: reader.result });
      }
    };
    reader.readAsDataURL(file);
    input.value = '';
  }
</script>

<svelte:window onclick={() => { editMetaOpen = false; }} />

<div class="sidebar-head-wrap">
  <!-- Window topbar with traffic light clearance + file actions + Ishmael collapse button -->
  <div class="sidebar-header" data-tauri-drag-region>
    {#if projectStore.isOpen}
      <div class="sidebar-actions">
        <div class="sidebar-sort-wrap">
          <button
            type="button"
            class="sidebar-icon-btn"
            data-testid="sidebar-sort-button"
            title={t('sidebar.sort.button')}
            aria-label={t('sidebar.sort.button')}
            aria-haspopup="menu"
            aria-expanded={sortMenuOpen}
            onclick={onToggleSortMenu}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 3v10M4 13l-2-2M4 13l2-2M12 13V3M12 3l-2 2M12 3l2 2"/></svg>
          </button>
          {#if sortMenuOpen}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div
              class="sidebar-sort-menu"
              data-testid="sidebar-sort-menu"
              role="menu"
              tabindex="-1"
              onclick={(e) => e.stopPropagation()}
            >
              {#each sortOptions as opt (opt.id)}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={projectStore.sortMode === opt.id}
                  class="sidebar-sort-item"
                  class:sidebar-sort-item-active={projectStore.sortMode === opt.id}
                  data-testid="sidebar-sort-{opt.id}"
                  onclick={() => onSelectSort(opt.id)}
                >
                  <span class="sidebar-sort-check">{projectStore.sortMode === opt.id ? '\u2713' : ''}</span>
                  <span class="sidebar-sort-label">{t(opt.labelKey)}</span>
                </button>
              {/each}
              <div class="sidebar-sort-separator" role="separator"></div>
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={fileMetaStore.showFileMeta}
                class="sidebar-sort-item"
                data-testid="sidebar-toggle-file-meta"
                onclick={() => fileMetaStore.setShowFileMeta(!fileMetaStore.showFileMeta)}
              >
                <span class="sidebar-sort-check">{fileMetaStore.showFileMeta ? '\u2713' : ''}</span>
                <span class="sidebar-sort-label">{t('sidebar.showFileMeta')}</span>
              </button>
            </div>
          {/if}
        </div>
        <button
          type="button"
          class="sidebar-icon-btn"
          data-testid="sidebar-new-file"
          onclick={onStartCreateFile}
          title={t('sidebar.newFile', { shortcut: newFileShortcutLabel })}
          aria-label={t('sidebar.newFile', { shortcut: newFileShortcutLabel })}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
        </button>
        <button
          type="button"
          class="sidebar-icon-btn"
          data-testid="sidebar-new-folder"
          onclick={onStartCreateFolder}
          title={t('sidebar.newFolder')}
          aria-label={t('sidebar.newFolder')}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M2 5h4l2 2h6v6H2z"/></svg>
        </button>
        {#if !platform.isMobile}
          <button
            type="button"
            class="sidebar-icon-btn"
            data-testid="sidebar-collapse-btn"
            onclick={() => uiStore.toggleSidebar()}
            title={t('sidebar.collapseSidebar')}
            aria-label={t('sidebar.collapseSidebar')}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <path d="M6 2.5v11" />
            </svg>
          </button>
        {/if}
      </div>
    {:else}
      {#if libraryMode}
        <button type="button" class="sidebar-open-btn" data-testid="sidebar-new-project" onclick={onStartNewProject}>{t('welcome.newProject')}</button>
      {:else}
        <button type="button" class="sidebar-open-btn" data-testid="sidebar-open-folder" onclick={onOpenDirectory}>{t('sidebar.openFolder')}</button>
      {/if}
    {/if}
  </div>

  <!-- Book Identity Header (optional cover + series + title/switcher + subtitle + author) -->
  {#if projectStore.isOpen}
    <div class="book-identity" data-testid="sidebar-book-header">
      {#if bookMetaStore.meta.coverDataUrl}
        <div class="book-cover">
          <img src={bookMetaStore.meta.coverDataUrl} alt={displayTitle} class="book-cover-img" />
        </div>
      {/if}

      <button
        type="button"
        class="book-switch-trigger"
        data-testid="sidebar-switch-btn"
        onclick={onToggleSwitcher}
        title={t('sidebar.switchProject', { shortcut: switchProjectShortcutLabel })}
        aria-expanded={switcherOpen}
      >
        {#if seriesEyebrow}
          <span class="book-series">{seriesEyebrow}</span>
        {/if}
        <span class="book-title-row">
          {#if !bookMetaStore.meta.coverDataUrl}
            <svg class="book-title-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2H8v11.5H3.5A1.5 1.5 0 0 0 2 15V3.5z" />
              <path d="M14 3.5A1.5 1.5 0 0 0 12.5 2H8v11.5h4.5A1.5 1.5 0 0 1 14 15V3.5z" />
            </svg>
          {/if}
          <span class="book-title">{displayTitle}</span>
          {#if folderSlug && folderSlug !== displayTitle}
            <span class="sr-only">{folderSlug}</span>
          {/if}
          <svg class="book-switch-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
            <path d={switcherOpen ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
          </svg>
        </span>
        {#if displaySubtitle}
          <span class="book-subtitle">{displaySubtitle}</span>
        {/if}
        {#if bookMetaStore.meta.author.trim()}
          <span class="book-author">{t('sidebar.book.byAuthor', { author: bookMetaStore.meta.author.trim() })}</span>
        {/if}
      </button>

      <button
        type="button"
        class="book-meta-edit-btn"
        data-testid="book-meta-edit-btn"
        title={t('sidebar.book.editMeta')}
        aria-label={t('sidebar.book.editMeta')}
        onclick={(e) => { e.stopPropagation(); editMetaOpen = !editMetaOpen; }}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z" />
        </svg>
      </button>

      {#if editMetaOpen}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="book-meta-popover"
          data-testid="book-meta-editor"
          onclick={(e) => e.stopPropagation()}
        >
          <label class="book-meta-field">
            <span>{t('sidebar.book.series')}</span>
            <input
              type="text"
              value={bookMetaStore.meta.series}
              oninput={(e) => bookMetaStore.update({ series: (e.currentTarget as HTMLInputElement).value })}
              placeholder={t('sidebar.book.defaultSeries')}
            />
          </label>
          <label class="book-meta-field">
            <span>{t('sidebar.book.title')}</span>
            <input
              type="text"
              value={bookMetaStore.meta.title}
              oninput={(e) => bookMetaStore.update({ title: (e.currentTarget as HTMLInputElement).value })}
              placeholder={projectStore.name}
            />
          </label>
          <label class="book-meta-field">
            <span>{t('sidebar.book.subtitle')}</span>
            <input
              type="text"
              value={bookMetaStore.meta.subtitle}
              oninput={(e) => bookMetaStore.update({ subtitle: (e.currentTarget as HTMLInputElement).value })}
            />
          </label>
          <label class="book-meta-field">
            <span>{t('sidebar.book.author')}</span>
            <input
              type="text"
              value={bookMetaStore.meta.author}
              oninput={(e) => bookMetaStore.update({ author: (e.currentTarget as HTMLInputElement).value })}
            />
          </label>
          <div class="book-meta-cover-actions">
            <input
              bind:this={coverFileInput}
              type="file"
              accept="image/*"
              class="sr-only"
              onchange={handleCoverPick}
            />
            <button type="button" class="novelist-btn novelist-btn-ghost novelist-btn-sm" onclick={() => coverFileInput?.click()}>
              {t('sidebar.book.coverChoose')}
            </button>
            {#if bookMetaStore.meta.coverDataUrl}
              <button type="button" class="novelist-btn novelist-btn-quiet novelist-btn-sm" onclick={() => bookMetaStore.update({ coverDataUrl: null })}>
                {t('sidebar.book.coverClear')}
              </button>
            {/if}
          </div>
          <div class="book-meta-footer">
            <button type="button" class="novelist-btn novelist-btn-quiet novelist-btn-sm" onclick={() => bookMetaStore.reset()}>
              {t('sidebar.book.reset')}
            </button>
            <button type="button" class="novelist-btn novelist-btn-primary novelist-btn-sm" onclick={() => { editMetaOpen = false; }}>
              {t('sidebar.book.done')}
            </button>
          </div>
        </div>
      {/if}

      {#if switcherOpen}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="project-switcher" data-testid="project-switcher" onclick={(e) => e.stopPropagation()}>
          <div class="project-switcher-header">
            <span>{t('sidebar.projects')}</span>
          </div>
          {#if libraryMode}
            {#each libraryProjects as project, i (project.path)}
              <div
                class="project-switcher-row"
                class:project-switcher-row-active={project.path === projectStore.dirPath}
              >
                <button
                  type="button"
                  class="project-switcher-item"
                  data-testid="project-switcher-library-{i}"
                  onclick={() => onSwitchToProject(project.path)}
                >
                  <span class="project-switcher-name">{project.name}</span>
                  {#if project.path === projectStore.dirPath}
                    <span class="project-switcher-check">&#x2713;</span>
                  {/if}
                </button>
              </div>
            {/each}
          {:else}
            {#each recentProjects as project, i (project.path)}
              <div
                class="project-switcher-row"
                class:project-switcher-row-active={project.path === projectStore.dirPath}
              >
                <button
                  type="button"
                  class="project-switcher-item"
                  onclick={() => onSwitchToProject(project.path)}
                >
                  <span class="project-switcher-num">{i < 9 ? i + 1 : '·'}</span>
                  <span class="project-switcher-name">{project.name}</span>
                  {#if project.path === projectStore.dirPath}
                    <span class="project-switcher-check">&#x2713;</span>
                  {/if}
                </button>
                <button
                  type="button"
                  class="project-switcher-action-btn"
                  class:active={project.pinned}
                  data-testid="project-switcher-pin-{i}"
                  onclick={(e) => onTogglePinProject(e, project)}
                  title={project.pinned ? t('welcome.unpinProject') : t('welcome.pinProject')}
                  aria-label={project.pinned ? t('welcome.unpinProject') : t('welcome.pinProject')}
                >
                  <svg width="11" height="11" viewBox="0 0 16 16" fill={project.pinned ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M10 2l4 4-3 1-1 4-4-4 4-1 0-4zM6 10l-3 4"/>
                  </svg>
                </button>
                <button
                  type="button"
                  class="project-switcher-action-btn project-switcher-remove-btn"
                  onclick={(e) => onRemoveProject(e, project.path)}
                  title={t('sidebar.removeProject')}
                  aria-label={t('sidebar.removeProject')}
                >
                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4l8 8M12 4l-8 8"/></svg>
                </button>
              </div>
            {/each}
          {/if}
          <div class="project-switcher-divider"></div>
          <div class="project-switcher-row">
            {#if libraryMode}
              <button type="button" class="project-switcher-item" data-testid="project-switcher-new-project" onclick={onStartNewProject}>
                <span class="project-switcher-num">+</span>
                <span class="project-switcher-name">{t('welcome.newProject')}</span>
              </button>
            {:else}
              <button type="button" class="project-switcher-item" onclick={() => { void onOpenDirectory(); }}>
                <span class="project-switcher-num">+</span>
                <span class="project-switcher-name">{t('sidebar.openFolderEllipsis')}</span>
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sidebar-head-wrap {
    flex-shrink: 0;
  }
  .sidebar-header {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    min-height: 38px;
    padding: 8px 10px 4px 76px;
    -webkit-app-region: drag;
    user-select: none;
  }
  .sidebar-actions {
    display: flex;
    align-items: center;
    gap: 3px;
    -webkit-app-region: no-drag;
  }
  .sidebar-sort-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }
  .sidebar-sort-menu {
    position: absolute;
    top: 100%;
    right: 0;
    margin-top: 4px;
    min-width: 180px;
    padding: 4px;
    border-radius: 8px;
    background: var(--novelist-bg);
    border: 1px solid var(--novelist-border);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
    z-index: 70;
  }
  .sidebar-sort-item {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text);
    font-size: 0.78rem;
    text-align: left;
    cursor: pointer;
    transition: background 80ms;
  }
  .sidebar-sort-separator {
    height: 1px;
    margin: 4px 8px;
    background: var(--novelist-border-subtle, var(--novelist-border));
  }
  .sidebar-sort-item:hover {
    background: var(--novelist-sidebar-hover);
  }
  .sidebar-sort-item-active {
    color: var(--novelist-accent);
  }
  .sidebar-sort-check {
    display: inline-flex;
    justify-content: center;
    width: 12px;
    color: var(--novelist-accent);
    flex-shrink: 0;
  }
  .sidebar-sort-label {
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .sidebar-icon-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    transition: background 100ms, color 100ms;
  }
  .sidebar-icon-btn:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-accent);
  }
  .sidebar-open-btn {
    width: 100%;
    padding: 6px 12px;
    border: 1px solid var(--novelist-border);
    border-radius: 6px;
    background: transparent;
    color: var(--novelist-text-secondary);
    font-size: 0.78rem;
    cursor: pointer;
    transition: border-color 100ms, color 100ms;
    -webkit-app-region: no-drag;
  }
  .sidebar-open-btn:hover {
    border-color: var(--novelist-accent);
    color: var(--novelist-text);
  }

  /* Book Identity Header */
  .book-identity {
    position: relative;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 2px 10px 10px;
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
  }
  .book-cover {
    width: 34px;
    height: 48px;
    border-radius: 4px;
    overflow: hidden;
    border: 1px solid var(--novelist-border);
    background: var(--novelist-bg-tertiary);
    flex-shrink: 0;
  }
  .book-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .book-meta-edit-btn {
    width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    padding: 0;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text-tertiary);
    cursor: pointer;
    opacity: 0;
    transition: opacity 120ms ease, color 120ms ease, background 120ms ease;
  }
  .book-identity:hover .book-meta-edit-btn,
  .book-identity:focus-within .book-meta-edit-btn,
  .book-meta-edit-btn:focus-visible {
    opacity: 1;
  }
  .book-meta-edit-btn:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-accent);
  }
  .book-switch-trigger {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 5px 8px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
    transition: background 100ms ease;
  }
  .book-switch-trigger:hover {
    background: var(--novelist-sidebar-hover);
  }
  .book-series {
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.03em;
    color: var(--novelist-text-tertiary);
    line-height: 1.35;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .book-title-row {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
  }
  .book-title-icon {
    flex-shrink: 0;
    color: var(--novelist-text-secondary);
    opacity: 0.65;
  }
  .book-title {
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 600;
    line-height: 1.4;
    letter-spacing: 0.02em;
    color: var(--novelist-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .book-switch-chevron {
    flex-shrink: 0;
    color: var(--novelist-text-tertiary);
    opacity: 0.7;
  }
  .book-subtitle {
    font-size: 11.5px;
    line-height: 1.4;
    font-style: normal;
    color: var(--novelist-text-secondary);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .book-author {
    font-size: 11px;
    line-height: 1.35;
    color: var(--novelist-text-tertiary);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Inline book details editor popover */
  .book-meta-popover {
    position: absolute;
    top: calc(100% + 4px);
    left: 10px;
    right: 10px;
    z-index: 65;
    padding: 10px;
    border-radius: 8px;
    background: var(--novelist-sheet-bg, var(--novelist-bg));
    border: 1px solid var(--novelist-border);
    box-shadow: 0 8px 24px rgba(26, 25, 23, 0.14);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .book-meta-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 11px;
    color: var(--novelist-text-secondary);
  }
  .book-meta-field input {
    width: 100%;
    padding: 5px 8px;
    border: 1px solid var(--novelist-border);
    border-radius: 5px;
    background: var(--novelist-bg);
    color: var(--novelist-text);
    font-size: 12px;
    outline: none;
  }
  .book-meta-field input:focus {
    border-color: var(--novelist-accent);
  }
  .book-meta-cover-actions,
  .book-meta-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }

  /* Project switcher popup (anchored beneath the book identity block) */
  .project-switcher {
    position: absolute;
    top: calc(100% + 4px);
    left: 8px;
    right: 8px;
    padding: 4px;
    border-radius: 8px;
    background: var(--novelist-bg);
    border: 1px solid var(--novelist-border);
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.14);
    z-index: 60;
    max-height: 360px;
    overflow-y: auto;
  }
  .project-switcher-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px 4px;
    font-size: 0.68rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--novelist-text-tertiary);
  }
  .project-switcher-row {
    display: flex;
    align-items: center;
    position: relative;
    padding-right: 4px;
    border-radius: 5px;
    transition: background 80ms;
  }
  .project-switcher-row:hover {
    background: var(--novelist-sidebar-hover);
  }
  .project-switcher-row-active {
    background: var(--novelist-sidebar-active);
  }
  .project-switcher-action-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-tertiary);
    cursor: pointer;
    flex-shrink: 0;
    margin-left: 1px;
    opacity: 0;
    transition: opacity 0.15s, color 0.15s, background 0.15s;
  }
  .project-switcher-row:hover .project-switcher-action-btn,
  .project-switcher-action-btn.active {
    opacity: 1;
  }
  .project-switcher-action-btn:hover {
    background: color-mix(in srgb, var(--novelist-text) 8%, transparent);
    color: var(--novelist-text);
  }
  .project-switcher-action-btn.active {
    color: var(--novelist-accent);
  }
  .project-switcher-remove-btn:hover {
    color: #e5484d;
    background: #e5484d12;
  }
  .project-switcher-item {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1;
    min-width: 0;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text);
    font-size: 0.78rem;
    text-align: left;
    cursor: pointer;
  }
  .project-switcher-num {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: 4px;
    background: var(--novelist-bg-tertiary);
    color: var(--novelist-text-secondary);
    font-size: 0.68rem;
    font-weight: 600;
    flex-shrink: 0;
  }
  .project-switcher-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .project-switcher-check {
    margin-left: auto;
    color: var(--novelist-accent);
    font-size: 0.78rem;
    flex-shrink: 0;
  }
  .project-switcher-divider {
    height: 1px;
    margin: 4px 8px;
    background: var(--novelist-border-subtle, var(--novelist-border));
  }

  :global(html[data-mobile='true']) .sidebar-header {
    padding: 8px 10px 4px 12px;
  }

  @media (pointer: coarse) {
    .sidebar-icon-btn,
    .book-meta-edit-btn {
      width: 44px;
      height: 44px;
    }
    .sidebar-sort-item,
    .project-switcher-item {
      min-height: 44px;
    }
    .project-switcher-action-btn {
      width: 44px;
      height: 44px;
    }
  }

  @media (hover: none) {
    .project-switcher-action-btn,
    .book-meta-edit-btn {
      opacity: 1;
    }
  }
</style>
