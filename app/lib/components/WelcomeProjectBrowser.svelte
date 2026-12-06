<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { open as openDialog } from '@tauri-apps/plugin-dialog';
  import { commands } from '$lib/ipc/commands';
  import type { FolderProject, RecentProject } from '$lib/ipc/commands';
  import { i18n, t } from '$lib/i18n';
  import { formatRelativeTime } from '$lib/stores/file-meta.svelte';
  import {
    PROJECT_BROWSE_SORTS,
    PROJECT_PAGE_SIZE,
    filterByName,
    mergeBrowsableProjects,
    paginate,
    sortBrowsableProjects,
    type ProjectBrowseSort,
  } from '$lib/utils/project-browser';
  import { shortenHomePath } from '$lib/utils/path';
  import ListPagination from './ListPagination.svelte';

  interface Props {
    recentProjects: RecentProject[];
    onOpen: (path: string) => void;
  }

  let { recentProjects, onOpen }: Props = $props();

  const SORT_KEY = 'novelist.welcome.projectSort';
  /** Hundreds of folders still produce at most this many rows per page. */
  const MAX_ENTRIES_HINT = 2000;

  function savedSort(): ProjectBrowseSort {
    try {
      const value = localStorage.getItem(SORT_KEY);
      return PROJECT_BROWSE_SORTS.includes(value as ProjectBrowseSort) ? (value as ProjectBrowseSort) : 'recent';
    } catch {
      return 'recent';
    }
  }

  let folder = $state<string | null>(null);
  let folderLoaded = $state(false);
  let folderProjects = $state<FolderProject[]>([]);
  let folderTruncated = $state(false);
  let folderError = $state('');
  let scanning = $state(false);
  let query = $state('');
  let sort = $state<ProjectBrowseSort>(savedSort());
  let page = $state(1);
  let now = $state(Date.now());
  let scanGeneration = 0;
  let listEl = $state<HTMLUListElement | null>(null);

  const merged = $derived(mergeBrowsableProjects(folderProjects, recentProjects));
  const filtered = $derived(filterByName(merged, query));
  const sorted = $derived(sortBrowsableProjects(filtered, sort));
  const slice = $derived(paginate(sorted, page, PROJECT_PAGE_SIZE));

  onMount(() => {
    void loadFolder();
  });

  async function loadFolder() {
    const result = await commands.getProjectsFolder();
    folderLoaded = true;
    if (result.status === 'ok') {
      folder = result.data;
      if (folder) await scan(folder);
    } else {
      folderError = t('welcome.browser.loadFailed', { error: result.error });
    }
  }

  async function scan(parent: string) {
    const generation = ++scanGeneration;
    scanning = true;
    const result = await commands.listFolderProjects(parent);
    if (generation !== scanGeneration) return;
    scanning = false;
    now = Date.now();
    if (result.status === 'ok') {
      folderProjects = result.data.projects;
      folderTruncated = result.data.truncated;
      folderError = '';
    } else {
      folderProjects = [];
      folderTruncated = false;
      folderError = t('welcome.browser.loadFailed', { error: result.error });
    }
  }

  async function chooseFolder() {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: t('welcome.browser.chooseFolderTitle'),
      defaultPath: folder ?? undefined,
    });
    if (typeof picked !== 'string') return;
    const result = await commands.setProjectsFolder(picked);
    if (result.status === 'error') {
      folderError = t('welcome.browser.loadFailed', { error: result.error });
      return;
    }
    folder = result.data;
    page = 1;
    if (folder) await scan(folder);
  }

  function setQuery(value: string) {
    query = value;
    page = 1;
  }

  function setSort(value: ProjectBrowseSort) {
    sort = value;
    page = 1;
    try { localStorage.setItem(SORT_KEY, value); } catch { /* per-viewer convenience only */ }
  }

  function goTo(next: number) {
    page = Math.min(Math.max(1, next), slice.pageCount);
  }

  /** PageUp/PageDown turn pages; focus moves to the new page's first row. */
  async function onListKeydown(event: KeyboardEvent) {
    const step = event.key === 'PageDown' ? 1 : event.key === 'PageUp' ? -1 : 0;
    const next = slice.page + step;
    if (step === 0 || next < 1 || next > slice.pageCount) return;
    event.preventDefault();
    goTo(next);
    await tick();
    listEl?.querySelector<HTMLButtonElement>('button.row')?.focus();
  }

  function onSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.isComposing && slice.items.length > 0) {
      event.preventDefault();
      onOpen(slice.items[0].path);
    }
  }

  function modifiedLabel(time: number): string {
    return t('welcome.browser.modified', {
      time: formatRelativeTime(time, i18n.locale, now, t('sidebar.fileMeta.justNow')),
    });
  }
</script>

<div class="browser" data-testid="project-browser">
  <div class="folder-row" data-testid="project-browser-folder">
    {#if folder}
      <span class="folder-label">{t('welcome.browser.folderLabel')}</span>
      <code class="folder-path" title={folder}>{shortenHomePath(folder)}</code>
      <button type="button" class="link-btn" onclick={() => folder && scan(folder)} disabled={scanning} data-testid="project-browser-refresh">
        {t('welcome.browser.refresh')}
      </button>
      <button type="button" class="link-btn" onclick={chooseFolder} data-testid="project-browser-change-folder">
        {t('welcome.browser.changeFolder')}
      </button>
    {:else if folderLoaded}
      <p class="folder-hint">{t('welcome.browser.noFolder')}</p>
      <button type="button" class="choose-btn" onclick={chooseFolder} data-testid="project-browser-choose-folder">
        {t('welcome.browser.chooseFolder')}
      </button>
    {/if}
  </div>

  <div class="toolbar">
    <input
      type="search"
      class="search"
      value={query}
      oninput={(event) => setQuery(event.currentTarget.value)}
      onkeydown={onSearchKeydown}
      placeholder={t('welcome.browser.searchPlaceholder')}
      aria-label={t('welcome.browser.search')}
      spellcheck="false"
      data-testid="project-browser-search"
    />
    <select
      class="sort"
      value={sort}
      onchange={(event) => setSort(event.currentTarget.value as ProjectBrowseSort)}
      aria-label={t('welcome.browser.sort')}
      data-testid="project-browser-sort"
    >
      {#each PROJECT_BROWSE_SORTS as option (option)}
        <option value={option}>{t(`welcome.browser.sort.${option}`)}</option>
      {/each}
    </select>
  </div>

  <p class="count" data-testid="project-browser-count">{t('welcome.browser.count', { count: slice.total })}</p>

  {#if slice.items.length > 0}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <ul class="rows" data-testid="project-browser-list" bind:this={listEl} onkeydown={onListKeydown}>
      {#each slice.items as project, index (project.path)}
        <li>
          <button
            type="button"
            class="row"
            onclick={() => onOpen(project.path)}
            title={project.path}
            data-testid="project-browser-item-{index}"
            data-path={project.path}
          >
            <span class="row-name">{project.name}</span>
            <span class="row-meta">
              {#if project.pinned}
                <span class="badge">{t('welcome.browser.pinnedBadge')}</span>
              {:else if project.lastOpened !== null}
                <span class="badge">{t('welcome.browser.recentBadge')}</span>
              {/if}
              {#if !project.isProject}
                <span class="badge muted">{t('welcome.browser.plainFolder')}</span>
              {/if}
              <span class="row-detail">
                {#if project.modifiedAt !== null}
                  {modifiedLabel(project.modifiedAt)}
                {:else}
                  {shortenHomePath(project.path)}
                {/if}
              </span>
            </span>
          </button>
        </li>
      {/each}
    </ul>
  {:else if query.trim()}
    <p class="empty" data-testid="project-browser-no-match">{t('welcome.browser.noMatch', { query: query.trim() })}</p>
  {:else if folder && !scanning && !folderError}
    <p class="empty" data-testid="project-browser-empty">{t('welcome.browser.empty')}</p>
  {/if}

  <ListPagination
    page={slice.page}
    pageCount={slice.pageCount}
    onChange={goTo}
    testId="project-browser-pagination"
    label={t('welcome.browser.pages')}
  />

  {#if folderTruncated}
    <p class="note" data-testid="project-browser-truncated">{t('welcome.browser.truncated', { count: MAX_ENTRIES_HINT })}</p>
  {/if}
  {#if folderError}
    <p class="note error" role="alert" data-testid="project-browser-error">{folderError}</p>
  {/if}
</div>

<style>
  .browser {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    gap: 0.5rem;
    min-height: 0;
  }
  .folder-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem;
    font-size: 0.8rem;
    color: var(--novelist-text-secondary);
  }
  .folder-label { white-space: nowrap; }
  .folder-path {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: var(--novelist-code-bg, var(--novelist-bg-secondary));
    padding: 1px 5px;
    border-radius: 3px;
  }
  .folder-hint { margin: 0; flex-basis: 100%; line-height: 1.45; }
  .link-btn {
    border: none;
    background: transparent;
    color: var(--novelist-accent);
    cursor: pointer;
    font-size: 0.8rem;
    padding: 0.1rem 0.25rem;
    border-radius: 3px;
  }
  .link-btn:hover:not(:disabled) { text-decoration: underline; }
  .link-btn:disabled { opacity: 0.5; cursor: default; }
  .choose-btn {
    padding: 0.35rem 0.9rem;
    border: 1px solid var(--novelist-border);
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text);
    cursor: pointer;
    font-size: 0.85rem;
  }
  .choose-btn:hover { border-color: var(--novelist-accent); }
  .toolbar {
    display: flex;
    gap: 0.5rem;
  }
  .search, .sort {
    font-size: 0.85rem;
    padding: 0.3rem 0.5rem;
    border: 1px solid var(--novelist-border);
    border-radius: 4px;
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    min-height: 2rem;
  }
  .search { flex: 1; min-width: 0; }
  .sort { flex-shrink: 0; }
  .search:focus-visible, .sort:focus-visible, .row:focus-visible, .link-btn:focus-visible, .choose-btn:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 1px;
  }
  .count {
    margin: 0;
    font-size: 0.75rem;
    color: var(--novelist-text-secondary);
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    flex: 0 1 auto;
    min-height: 0;
  }
  .rows li + li { border-top: 1px solid var(--novelist-border); }
  .row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 0.75rem;
    width: 100%;
    padding: 0.45rem 0.5rem;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text);
    text-align: left;
    cursor: pointer;
  }
  .row:hover { background: var(--novelist-bg-secondary); }
  .row-name {
    font-size: 0.95rem;
    font-weight: 500;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .row-meta {
    display: flex;
    align-items: baseline;
    gap: 0.35rem;
    flex-shrink: 1;
    min-width: 0;
    font-size: 0.75rem;
    color: var(--novelist-text-secondary);
  }
  .row-detail {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badge {
    flex-shrink: 0;
    padding: 0 0.35rem;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--novelist-accent) 45%, transparent);
    color: var(--novelist-accent);
    font-size: 0.7rem;
    line-height: 1.4;
  }
  .badge.muted {
    border-color: var(--novelist-border);
    color: var(--novelist-text-secondary);
  }
  .empty, .note {
    margin: 0;
    font-size: 0.82rem;
    color: var(--novelist-text-secondary);
    text-align: center;
  }
  .empty { padding: 1rem 0; }
  .error { color: var(--novelist-error, #e5484d); overflow-wrap: anywhere; }
  @media (pointer: coarse) {
    .row { min-height: 44px; align-items: center; }
  }
</style>
