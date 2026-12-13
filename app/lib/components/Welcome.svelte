<script lang="ts">
  import { onMount } from 'svelte';
  import { commands } from '$lib/ipc/commands';
  import type { RecentProject } from '$lib/ipc/commands';
  import { i18n, t } from '$lib/i18n';
  import { formatShortcut, shortcutsStore } from '$lib/stores/shortcuts.svelte';
  import { platform } from '$lib/stores/platform.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { formatRelativeTime } from '$lib/stores/file-meta.svelte';
  import { pickBrowserFile, stageBrowserFile } from '$lib/services/mobile-files';
  import { shortenHomePath } from '$lib/utils/path';
  import WelcomeProjectBrowser from './WelcomeProjectBrowser.svelte';

  interface Props {
    onOpenFile: () => void;
    onOpenDirectory: () => void;
    onOpenRecent: (path: string) => void;
    onNewFile: () => void;
    onNewProject?: () => void;
    /** Mobile "Download from cloud" opens this Settings section ('sync'). */
    onOpenSettingsSection?: (section: string) => void;
  }
  let {
    onOpenFile,
    onOpenDirectory,
    onOpenRecent,
    onNewFile,
    onNewProject,
    onOpenSettingsSection = (section: string) => uiStore.openSettings(section),
  }: Props = $props();

  type LibraryProject = { path: string; name: string; modified_at: number | null };

  const MAX_RECENT_DISPLAY = 7;
  /** Mobile has no arbitrary directories: the welcome screen lists the sandbox library. */
  const isMobile = platform.isMobile;

  type WelcomeTab = 'recent' | 'all';
  const TAB_KEY = 'novelist.welcome.tab';

  let recentProjects = $state<RecentProject[]>([]);
  let recentLoaded = $state(false);
  /** `null` until the user picks a tab: then Recent, or All when nothing is recent. */
  let chosenTab = $state<WelcomeTab | null>(savedTab());
  let tab = $derived<WelcomeTab>(chosenTab ?? (recentLoaded && recentProjects.length === 0 ? 'all' : 'recent'));
  let draggingPath = $state<string | null>(null);
  let dragOverPath = $state<string | null>(null);

  let libraryProjects = $state<LibraryProject[]>([]);
  let libraryLoaded = $state(false);
  let libraryNow = $state(Date.now());
  let libraryLoadError = $state('');
  let importError = $state('');
  let importingProject = $state(false);
  let libraryGeneration = 0;

  let visibleProjects = $derived(recentProjects.slice(0, MAX_RECENT_DISPLAY));
  let overflowCount = $derived(Math.max(0, recentProjects.length - MAX_RECENT_DISPLAY));
  let switchProjectShortcutLabel = $derived(formatShortcut(shortcutsStore.get('command-palette')));

  onMount(() => {
    if (!isMobile) {
      void refresh();
      return;
    }
    void refreshLibrary();
    // Projects can arrive while the app is backgrounded (sync, Files app).
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void refreshLibrary();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  async function refresh() {
    const result = await commands.getRecentProjects();
    if (result.status === 'ok') {
      recentProjects = result.data;
    }
    recentLoaded = true;
  }

  function savedTab(): WelcomeTab | null {
    try {
      const value = localStorage.getItem(TAB_KEY);
      return value === 'recent' || value === 'all' ? value : null;
    } catch {
      return null;
    }
  }

  function selectTab(next: WelcomeTab, focus = false) {
    chosenTab = next;
    try { localStorage.setItem(TAB_KEY, next); } catch { /* per-viewer convenience only */ }
    if (focus) document.getElementById(`welcome-tab-${next}`)?.focus();
  }

  function onTabKeydown(event: KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next: WelcomeTab = event.key === 'Home' ? 'recent'
      : event.key === 'End' ? 'all'
      : tab === 'recent' ? 'all' : 'recent';
    selectTab(next, true);
  }

  async function refreshLibrary() {
    const generation = ++libraryGeneration;
    const result = await commands.listLibraryProjects();
    if (generation !== libraryGeneration) return;
    libraryLoaded = true;
    libraryNow = Date.now();
    if (result.status === 'ok') {
      libraryProjects = result.data;
      libraryLoadError = '';
    } else {
      libraryLoadError = t('library.loadFailed', { error: result.error });
    }
  }

  async function importProjectZip() {
    if (importingProject) return;
    importError = '';
    // Busy state starts after the pick: a dismissed picker may never report back.
    const file = await pickBrowserFile('.zip,application/zip');
    if (!file) return;
    importingProject = true;
    try {
      const staged = await stageBrowserFile(file);
      const result = await commands.importLibraryProject(staged);
      if (result.status === 'error') {
        importError = t('library.importFailed', { error: result.error });
        return;
      }
      void refreshLibrary();
      onOpenRecent(result.data);
    } catch (cause) {
      importError = t('library.importFailed', { error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      importingProject = false;
    }
  }

  function formatModified(modifiedAt: number): string {
    return formatRelativeTime(modifiedAt, i18n.locale, libraryNow, t('sidebar.fileMeta.justNow'));
  }

  async function removeProject(e: Event, path: string) {
    e.stopPropagation();
    await commands.removeRecentProject(path);
    recentProjects = recentProjects.filter(p => p.path !== path);
  }

  async function togglePin(e: Event, project: RecentProject) {
    e.stopPropagation();
    await commands.setProjectPinned(project.path, !project.pinned);
    await refresh();
  }

  function onDragStart(e: DragEvent, path: string) {
    draggingPath = path;
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', path);
    }
  }

  function onDragOver(e: DragEvent, path: string) {
    if (!draggingPath || draggingPath === path) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    dragOverPath = path;
  }

  function onDragLeave(path: string) {
    if (dragOverPath === path) dragOverPath = null;
  }

  async function onDrop(e: DragEvent, targetPath: string) {
    e.preventDefault();
    const source = draggingPath;
    draggingPath = null;
    dragOverPath = null;
    if (!source || source === targetPath) return;

    const next = [...recentProjects];
    const fromIdx = next.findIndex(p => p.path === source);
    const toIdx = next.findIndex(p => p.path === targetPath);
    if (fromIdx < 0 || toIdx < 0) return;

    // Can't cross pinned/unpinned boundary — pinning is a separate action.
    if (next[fromIdx].pinned !== next[toIdx].pinned) return;

    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);

    // Optimistic update then persist.
    recentProjects = next;
    await commands.reorderRecentProjects(next.map(p => p.path));
  }

  function onDragEnd() {
    draggingPath = null;
    dragOverPath = null;
  }

  const displayPath = shortenHomePath;
</script>

<div class="welcome-root novelist-view-fade-in" class:mobile={isMobile} data-testid="welcome-screen" data-tauri-drag-region>
  <div class="welcome-card">
    <div class="welcome-header">
      <h1 class="welcome-title">{t('app.name')}</h1>
      <p class="welcome-subtitle">{t(isMobile ? 'library.subtitle' : 'app.subtitle')}</p>
    </div>

    {#if isMobile}
      <div class="recent-section library-section">
        <div class="recent-header">
          <h2 class="recent-heading">{t('library.title')}</h2>
        </div>
        {#if libraryProjects.length > 0}
          <ul class="recent-list library-list" data-testid="welcome-library-list">
            {#each libraryProjects as project, index (project.path)}
              <li class="recent-row">
                <button
                  class="recent-item"
                  data-testid="library-project-{index}"
                  disabled={importingProject}
                  onclick={() => onOpenRecent(project.path)}
                >
                  <span class="recent-name">{project.name}</span>
                  {#if project.modified_at !== null}
                    <span class="recent-path">{formatModified(project.modified_at)}</span>
                  {/if}
                </button>
              </li>
            {/each}
          </ul>
        {:else if libraryLoaded && !libraryLoadError}
          <div class="empty-state" data-testid="welcome-library-empty">
            <p>{t('library.empty')}</p>
          </div>
        {/if}
      </div>

      {#if importError || libraryLoadError}
        <p class="library-error" role="alert" data-testid="welcome-library-error">{importError || libraryLoadError}</p>
      {/if}

      <div class="welcome-actions library-actions">
        {#if onNewProject}
          <button class="new-file-btn" data-testid="welcome-new-project" disabled={importingProject} onclick={onNewProject}>
            {t('welcome.newProject')}
          </button>
        {/if}
        <button class="open-btn" data-testid="welcome-import-project" disabled={importingProject} onclick={importProjectZip}>
          {importingProject ? t('library.importing') : t('library.importProject')}
        </button>
        <button class="open-btn" data-testid="welcome-cloud-download" disabled={importingProject} onclick={() => onOpenSettingsSection('sync')}>
          {t('library.cloudDownload')}
        </button>
        <!-- No native menu on mobile: Settings (language, theme, sync) is
             reachable before any project is open. -->
        <button class="open-btn" data-testid="welcome-settings" onclick={() => uiStore.openSettings()}>
          {t('command.openSettings')}
        </button>
      </div>
    {:else}
      <div class="welcome-tabs" role="tablist" aria-label={t('welcome.tabs')}>
        {#each [['recent', 'welcome.tab.recent'], ['all', 'welcome.tab.all']] as [id, label] (id)}
          <button
            type="button"
            role="tab"
            id="welcome-tab-{id}"
            class="welcome-tab"
            class:active={tab === id}
            aria-selected={tab === id}
            aria-controls="welcome-panel-{id}"
            tabindex={tab === id ? 0 : -1}
            onclick={() => selectTab(id as WelcomeTab)}
            onkeydown={onTabKeydown}
            data-testid="welcome-tab-{id}"
          >{t(label)}</button>
        {/each}
      </div>
    {#if tab === 'all'}
      <div class="recent-section all-panel" role="tabpanel" id="welcome-panel-all" aria-labelledby="welcome-tab-all">
        <WelcomeProjectBrowser {recentProjects} onOpen={onOpenRecent} />
      </div>
    {:else if recentProjects.length > 0}
      <div class="recent-section" role="tabpanel" id="welcome-panel-recent" aria-labelledby="welcome-tab-recent">
        <ul class="recent-list" aria-label={t('welcome.recentProjects')}>
          {#each visibleProjects as project, index (project.path)}
            <li
              class="recent-row"
              class:pinned={project.pinned}
              class:dragging={draggingPath === project.path}
              class:drag-over={dragOverPath === project.path && draggingPath !== project.path}
              draggable="true"
              ondragstart={(e) => onDragStart(e, project.path)}
              ondragover={(e) => onDragOver(e, project.path)}
              ondragleave={() => onDragLeave(project.path)}
              ondrop={(e) => onDrop(e, project.path)}
              ondragend={onDragEnd}
            >
              <button
                class="recent-item"
                data-testid="recent-project-{index}"
                onclick={() => onOpenRecent(project.path)}
              >
                <span class="recent-name">{project.name}</span>
                <span class="recent-path">{displayPath(project.path)}</span>
              </button>
              <button
                class="recent-action-btn"
                class:active={project.pinned}
                data-testid="recent-project-pin-{index}"
                onclick={(e) => togglePin(e, project)}
                title={project.pinned ? t('welcome.unpinProject') : t('welcome.pinProject')}
                aria-label={project.pinned ? t('welcome.unpinProject') : t('welcome.pinProject')}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill={project.pinned ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M10 2l4 4-3 1-1 4-4-4 4-1 0-4zM6 10l-3 4"/>
                </svg>
              </button>
              <button
                class="recent-action-btn recent-remove-btn"
                onclick={(e) => removeProject(e, project.path)}
                title={t('sidebar.removeProject')}
                aria-label={t('sidebar.removeProject')}
              >
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4l8 8M12 4l-8 8"/></svg>
              </button>
            </li>
          {/each}
        </ul>
        {#if overflowCount > 0}
          <p class="recent-overflow" data-testid="recent-overflow-hint">
            {t('welcome.moreProjectsHint', { count: overflowCount, shortcut: switchProjectShortcutLabel })}
          </p>
        {/if}
      </div>
    {:else}
      <div class="empty-state" role="tabpanel" id="welcome-panel-recent" aria-labelledby="welcome-tab-recent">
        <p>{t('welcome.noRecent')}</p>
      </div>
    {/if}
    {/if}

    {#if !isMobile}
      <div class="welcome-actions">
        <button class="new-file-btn" data-testid="welcome-new-file" onclick={onNewFile}>
          {t('welcome.newFile')}
        </button>
        {#if onNewProject}
          <button class="open-btn" data-testid="welcome-new-project" onclick={onNewProject}>
            {t('welcome.newProject')}
          </button>
        {/if}
        <button class="open-btn" data-testid="welcome-open-file" onclick={onOpenFile}>
          {t('welcome.openFile')}
        </button>
        <button class="open-btn" data-testid="welcome-open-folder" onclick={onOpenDirectory}>
          {t('welcome.openDirectory')}
        </button>
      </div>
    {/if}
  </div>
</div>

<style>
  .welcome-root {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    width: 100%;
    background: var(--novelist-bg);
  }

  .welcome-card {
    width: min(520px, calc(100% - 32px));
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
  }

  .welcome-header { text-align: center; }
  .welcome-title {
    font-size: 2.4rem;
    font-weight: 300;
    letter-spacing: 0.05em;
    margin: 0 0 0.25rem 0;
    color: var(--novelist-text);
  }
  .welcome-subtitle {
    font-size: 0.95rem;
    margin: 0;
    color: var(--novelist-text-secondary);
  }

  .welcome-tabs {
    display: flex;
    gap: 1rem;
    border-bottom: 1px solid var(--novelist-border);
    flex-shrink: 0;
  }
  .welcome-tab {
    padding: 0.35rem 0.1rem;
    margin-bottom: -1px;
    border: none;
    border-bottom: 2px solid transparent;
    background: transparent;
    font-size: 0.85rem;
    font-weight: 600;
    letter-spacing: 0.03em;
    color: var(--novelist-text-secondary);
    cursor: pointer;
  }
  .welcome-tab:hover { color: var(--novelist-text); }
  .welcome-tab.active {
    color: var(--novelist-text);
    border-bottom-color: var(--novelist-accent);
  }
  .welcome-tab:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 2px;
  }
  .all-panel { flex: 1 1 auto; }

  .recent-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-height: 0;
    overflow: hidden;
  }
  .recent-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .recent-heading {
    font-size: 0.85rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin: 0;
    color: var(--novelist-text-secondary);
  }

  .recent-list {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    max-height: 320px;
  }
  .recent-list li + li {
    border-top: 1px solid var(--novelist-border);
  }

  .recent-row {
    display: flex;
    align-items: center;
    position: relative;
    padding: 0 4px 0 0;
    border-radius: 4px;
    transition: background 0.1s, border-color 0.1s;
  }
  .recent-row:hover {
    background: var(--novelist-bg-secondary);
  }
  .recent-row.pinned {
    background: color-mix(in srgb, var(--novelist-accent) 4%, transparent);
  }
  .recent-row.pinned:hover {
    background: color-mix(in srgb, var(--novelist-accent) 8%, var(--novelist-bg-secondary));
  }
  .recent-row.dragging { opacity: 0.4; }
  .recent-row.drag-over {
    box-shadow: inset 0 2px 0 0 var(--novelist-accent);
  }

  .recent-item {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    padding: 0.6rem 0.5rem;
    background: transparent;
    border: none;
    text-align: left;
    cursor: pointer;
    border-radius: 4px;
    color: var(--novelist-text);
  }

  .recent-name {
    font-size: 1rem;
    font-weight: 500;
  }
  .recent-path {
    font-size: 0.82rem;
    color: var(--novelist-text-secondary);
    margin-top: 0.15rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .recent-action-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-tertiary, #b0b0b0);
    cursor: pointer;
    flex-shrink: 0;
    margin-left: 2px;
    opacity: 0;
    transition: opacity 0.15s, color 0.15s, background 0.15s;
  }
  .recent-row:hover .recent-action-btn,
  .recent-action-btn.active {
    opacity: 1;
  }
  .recent-action-btn:hover {
    background: color-mix(in srgb, var(--novelist-text) 8%, transparent);
    color: var(--novelist-text);
  }
  .recent-action-btn.active {
    color: var(--novelist-accent);
  }
  .recent-remove-btn:hover {
    color: #e5484d;
    background: #e5484d12;
  }

  .recent-overflow {
    margin: 0.4rem 0 0 0;
    padding: 0 4px;
    font-size: 0.78rem;
    color: var(--novelist-text-tertiary, var(--novelist-text-secondary));
    text-align: center;
  }

  .empty-state {
    text-align: center;
    padding: 1.5rem 0;
    color: var(--novelist-text-secondary);
    font-size: 0.95rem;
  }

  .welcome-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.75rem;
  }

  .new-file-btn {
    padding: 0.6rem 1rem;
    background: var(--novelist-accent);
    color: var(--novelist-on-accent);
    border: none;
    border-radius: 4px;
    font-size: 0.95rem;
    cursor: pointer;
    transition: opacity 0.1s;
  }
  .new-file-btn:hover { opacity: 0.9; }
  .welcome-actions button:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 3px;
  }

  .open-btn {
    padding: 0.6rem 1rem;
    background: transparent;
    color: var(--novelist-text-secondary);
    border: 1px solid var(--novelist-border);
    border-radius: 4px;
    font-size: 0.95rem;
    cursor: pointer;
    transition: border-color 0.1s, color 0.1s;
  }
  .open-btn:hover {
    border-color: var(--novelist-accent);
    color: var(--novelist-text);
  }

  /* Touch input: row actions have no hover to reveal them. */
  @media (hover: none) {
    .recent-action-btn { opacity: 1; }
  }
  @media (pointer: coarse) {
    .recent-action-btn { width: 44px; height: 44px; }
  }

  :global(html[data-layout='phone']) .welcome-card,
  .welcome-root.mobile .welcome-card {
    width: min(480px, calc(100% - 32px));
  }

  /* Mobile library */
  .welcome-root.mobile {
    box-sizing: border-box;
    padding:
      max(16px, env(safe-area-inset-top))
      env(safe-area-inset-right)
      max(16px, env(safe-area-inset-bottom))
      env(safe-area-inset-left);
  }
  .welcome-root.mobile .welcome-card {
    max-height: 100%;
    gap: 1.25rem;
  }
  .welcome-root.mobile .welcome-header,
  .library-actions,
  .library-error {
    flex-shrink: 0;
  }
  .welcome-root.mobile .welcome-title { font-size: 2rem; }
  .library-section { flex: 1 1 auto; }
  .library-list {
    flex: 1 1 auto;
    min-height: 0;
    max-height: none;
    overscroll-behavior: contain;
  }
  .welcome-root.mobile .recent-row:hover { background: transparent; }
  .welcome-root.mobile .recent-item {
    min-height: 44px;
    justify-content: center;
    padding: 0.7rem 0.75rem;
  }
  .welcome-root.mobile .recent-item:active:not(:disabled) {
    background: var(--novelist-bg-secondary);
  }
  .welcome-root.mobile .recent-item:disabled { cursor: default; }
  .library-error {
    margin: 0;
    color: var(--novelist-error, #e5484d);
    font-size: 0.85rem;
    text-align: center;
    overflow-wrap: anywhere;
  }
  .library-actions {
    flex-direction: column;
    align-items: stretch;
    gap: 0.6rem;
  }
  .library-actions button { min-height: 44px; }
  .library-actions button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style>
