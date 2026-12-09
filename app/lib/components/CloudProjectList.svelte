<script lang="ts">
  import type { CloudProject, LocalSyncProject } from '$lib/ipc/commands';
  import { i18n, t } from '$lib/i18n';
  import { formatRelativeTime } from '$lib/stores/file-meta.svelte';
  import { paginate } from '$lib/utils/project-browser';
  import {
    SYNC_PAGE_SIZE,
    SYNC_ROW_SORTS,
    SYNC_STATUS_FILTERS,
    buildSyncRows,
    countSyncRows,
    filterSyncRows,
    sortSyncRows,
    type SyncProjectRow,
    type SyncRowSort,
    type SyncStatusFilter,
  } from '$lib/utils/sync-project-rows';
  import ListPagination from './ListPagination.svelte';

  interface Props {
    projects: CloudProject[];
    localProjects: LocalSyncProject[];
    /** Folder searched for local projects; `null` when none is set. */
    localParent: string | null;
    /** Project ID being downloaded. */
    downloading: string | null;
    projectLabel: (project: CloudProject) => string;
    onDownload: (project: CloudProject) => void;
    onOpen?: (path: string) => void;
  }

  let { projects, localProjects, localParent, downloading, projectLabel, onDownload, onOpen }: Props = $props();

  let status = $state<SyncStatusFilter>('all');
  let sort = $state<SyncRowSort>('status');
  let query = $state('');
  let page = $state(1);
  /** Relative times are measured from when this listing arrived. */
  const now = $derived.by(() => {
    void projects;
    void localProjects;
    return Date.now();
  });

  const rows = $derived(buildSyncRows(projects, localProjects, projectLabel));
  const counts = $derived(countSyncRows(rows));
  const visible = $derived(sortSyncRows(filterSyncRows(rows, status, query), sort));
  const slice = $derived(paginate(visible, page, SYNC_PAGE_SIZE));

  function setStatus(next: SyncStatusFilter) {
    status = next;
    page = 1;
  }

  function setSort(next: SyncRowSort) {
    sort = next;
    page = 1;
  }

  function setQuery(next: string) {
    query = next;
    page = 1;
  }

  function statusLabel(row: SyncProjectRow): string {
    return t(row.pendingUpload ? 'cloud.projects.status.pending' : `cloud.projects.status.${row.status}`);
  }

  function modified(time: number): string {
    return t('cloud.projects.modified', {
      time: formatRelativeTime(time, i18n.locale, now, t('sidebar.fileMeta.justNow')),
    });
  }
</script>

{#if rows.length > 0}
  <p class="text-xs hint mb-2 verbose" data-testid="cloud-projects-status-hint">
    {t(localParent ? 'cloud.projects.statusHint' : 'cloud.projects.noLocalFolder')}
  </p>
  <div class="filters" role="group" aria-label={t('cloud.projects.filter')} data-testid="cloud-projects-filter">
    {#each SYNC_STATUS_FILTERS as option (option)}
      <button
        type="button"
        class="chip"
        class:active={status === option}
        aria-pressed={status === option}
        onclick={() => setStatus(option)}
        data-testid="cloud-projects-filter-{option}"
      >{t(`cloud.projects.filter.${option}`, { count: counts[option] })}</button>
    {/each}
  </div>
  <div class="toolbar">
    <input
      type="search"
      value={query}
      oninput={(event) => setQuery(event.currentTarget.value)}
      placeholder={t('cloud.projects.search')}
      aria-label={t('cloud.projects.search')}
      spellcheck="false"
      data-testid="cloud-projects-search"
    />
    <select
      value={sort}
      onchange={(event) => setSort(event.currentTarget.value as SyncRowSort)}
      aria-label={t('cloud.projects.sort')}
      data-testid="cloud-projects-sort"
    >
      {#each SYNC_ROW_SORTS as option (option)}
        <option value={option}>{t(`cloud.projects.sort.${option}`)}</option>
      {/each}
    </select>
  </div>
{:else if !localParent}
  <p class="text-xs hint mb-2 verbose" data-testid="cloud-projects-status-hint">{t('cloud.projects.noLocalFolder')}</p>
{/if}

<ul class="list projects" data-testid="cloud-projects-list">
  {#each slice.items as row (row.key)}
    <li class="project" data-testid="cloud-project" data-status={row.status}>
      <div class="min-w-0">
        <div class="text-sm truncate" data-testid="cloud-project-name">{row.name}</div>
        <div class="text-xs hint meta">
          <span class="status status-{row.status}" data-testid="cloud-project-status">{statusLabel(row)}</span>
          {#if row.modifiedAt !== null}
            <span>{modified(row.modifiedAt)}</span>
          {/if}
          {#if row.remote}
            <span class="id">{row.remote.project_id.slice(0, 12)}</span>
          {/if}
        </div>
      </div>
      {#if row.localPath}
        <button type="button" onclick={() => onOpen?.(row.localPath!)} data-testid="cloud-project-open">
          {t('cloud.projects.open')}
        </button>
      {:else if row.remote}
        {@const remote = row.remote}
        <button
          type="button"
          class="primary"
          disabled={downloading !== null}
          onclick={() => onDownload(remote)}
          data-testid="cloud-project-download"
        >
          {downloading === remote.project_id ? t('cloud.projects.downloading') : t('cloud.projects.download')}
        </button>
      {/if}
    </li>
  {/each}
</ul>
{#if rows.length > 0 && visible.length === 0}
  <p class="text-xs hint" data-testid="cloud-projects-no-match">{t('cloud.projects.noMatch')}</p>
{/if}
<ListPagination
  page={slice.page}
  pageCount={slice.pageCount}
  onChange={(next) => { page = next; }}
  testId="cloud-projects-pagination"
  label={t('cloud.projects.pages')}
/>

<style>
  .hint { color: var(--novelist-text-secondary); }
  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.35rem;
    margin-bottom: 0.5rem;
  }
  .chip {
    font-size: 0.75rem;
    padding: 0.15rem 0.6rem;
    min-height: 1.75rem;
    border-radius: 999px;
    border: 1px solid var(--novelist-border);
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    white-space: nowrap;
  }
  .chip.active {
    border-color: var(--novelist-accent);
    color: var(--novelist-accent);
    background: color-mix(in srgb, var(--novelist-accent) 8%, transparent);
  }
  .toolbar {
    display: flex;
    gap: 0.5rem;
    margin-bottom: 0.25rem;
  }
  .toolbar input,
  .toolbar select {
    font-size: 0.8125rem;
    padding: 0.3rem 0.5rem;
    border-radius: var(--novelist-control-radius);
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    border: 1px solid var(--novelist-border);
    min-height: 2.25rem;
  }
  .toolbar input { flex: 1; min-width: 0; }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .project {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.5rem 0;
    border-top: 1px solid var(--novelist-border);
  }
  .project:first-child { border-top: none; }
  .project button {
    font-size: 0.8125rem;
    padding: 0.375rem 0.75rem;
    border-radius: var(--novelist-control-radius);
    border: 1px solid var(--novelist-border);
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    cursor: pointer;
    min-height: 2.25rem;
    white-space: nowrap;
  }
  .project button.primary {
    background: var(--novelist-accent);
    border-color: var(--novelist-accent);
    color: var(--novelist-on-accent);
  }
  .project button:disabled { opacity: 0.6; cursor: default; }
  .chip:focus-visible, .toolbar input:focus-visible, .toolbar select:focus-visible, .project button:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 1px;
  }
  .meta {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .status-synced { color: var(--novelist-success); }
  .status-local { color: var(--novelist-text); }
  .status-remote { color: var(--novelist-accent); }
  .id { font-variant-numeric: tabular-nums; opacity: 0.7; }
  .min-w-0 { min-width: 0; }
  :global(.compact) .verbose { display: none; }
  @media (pointer: coarse) {
    .chip, .toolbar input, .toolbar select, .project button { min-height: 2.75rem; }
  }
</style>
