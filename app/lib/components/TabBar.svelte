<script lang="ts">
  import { tabsStore } from '$lib/stores/tabs.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { bookMetaStore } from '$lib/stores/book-meta.svelte';
  import { t } from '$lib/i18n';
  import EditorShareMenu from './EditorShareMenu.svelte';
  import ProjectSyncButton from './ProjectSyncButton.svelte';
  import { SIDEBAR_PATH_MIME, hasSidebarPath, openPathInPane } from '$lib/services/pane-drop';
  import { platform } from '$lib/stores/platform.svelte';

  interface Props {
    paneId?: string;
    paneIndex?: number;
  }

  let { paneId, paneIndex = 0 }: Props = $props();

  // Derive the effective pane id - fall back to active pane
  let effectivePaneId = $derived(paneId ?? tabsStore.activePaneId);
  let paneTabs = $derived(tabsStore.getPaneTabs(effectivePaneId));
  let paneActiveTabId = $derived(tabsStore.getPaneActiveTabId(effectivePaneId));
  let isCapsuleMode = $derived(
    paneTabs.length <= 1 && tabsStore.panes.length === 1 && !platform.touchShell,
  );
  let needsTrafficLightPad = $derived(
    !platform.isMobile && !uiStore.sidebarShown && paneIndex === 0,
  );
  let bookTitle = $derived(bookMetaStore.meta.title.trim() || projectStore.name);

  function stripProseExt(name: string): string {
    return name.replace(/\.(md|markdown|txt)$/i, '');
  }

  let barEl = $state<HTMLDivElement>();
  // Insertion index for a tab drop (null = no tab drag over this bar).
  let dropIndex = $state<number | null>(null);

  function handleTabClick(id: string) {
    tabsStore.setActivePane(effectivePaneId);
    tabsStore.activateTab(id);
  }

  function handleCloseTab(e: MouseEvent, id: string) {
    e.stopPropagation();
    tabsStore.closeTab(id);
  }

  function handleTabKeydown(e: KeyboardEvent, id: string) {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      handleTabClick(id);
    }
  }

  function handleAuxClick(e: MouseEvent, id: string) {
    if (e.button === 1) {
      e.preventDefault();
      tabsStore.closeTab(id);
    }
  }

  function handleDragStart(e: DragEvent, id: string) {
    e.dataTransfer?.setData('novelist/tab-id', id);
    e.dataTransfer?.setData('novelist/source-pane', effectivePaneId);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    uiStore.tabDragActive = true;
  }

  function handleDragEnd() {
    uiStore.tabDragActive = false;
    dropIndex = null;
  }

  /** Index where a drop would insert, based on cursor X vs each tab midpoint. */
  function computeInsertIndex(clientX: number): number {
    if (!barEl) return paneTabs.length;
    const items = Array.from(barEl.querySelectorAll('.tab-item')) as HTMLElement[];
    for (let i = 0; i < items.length; i++) {
      const r = items[i].getBoundingClientRect();
      if (clientX < r.left + r.width / 2) return i;
    }
    return items.length;
  }

  function handleDragOver(e: DragEvent) {
    const types = e.dataTransfer?.types;
    if (types?.includes('novelist/tab-id') || hasSidebarPath(types)) {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      if (types?.includes('novelist/tab-id')) dropIndex = computeInsertIndex(e.clientX);
    }
  }

  function handleDragLeave() {
    dropIndex = null;
  }

  function handleDrop(e: DragEvent) {
    if (!e.dataTransfer) return;
    const types = e.dataTransfer.types;
    const index = dropIndex ?? computeInsertIndex(e.clientX);
    dropIndex = null;
    uiStore.tabDragActive = false;

    if (hasSidebarPath(types)) {
      e.preventDefault();
      const path = e.dataTransfer.getData(SIDEBAR_PATH_MIME);
      if (path) void openPathInPane(effectivePaneId, path);
      return;
    }
    if (types.includes('novelist/tab-id')) {
      e.preventDefault();
      const tabId = e.dataTransfer.getData('novelist/tab-id');
      const sourcePaneId = e.dataTransfer.getData('novelist/source-pane');
      if (!tabId) return;
      if (sourcePaneId === effectivePaneId) {
        // Reorder within this pane. The computed index is visual (includes the
        // dragged tab), so shift left when moving a tab rightward.
        const from = paneTabs.findIndex(tb => tb.id === tabId);
        if (from === -1) return;
        tabsStore.reorderTabInPane(effectivePaneId, tabId, from < index ? index - 1 : index);
      } else {
        tabsStore.moveTabToPaneAt(tabId, effectivePaneId, index);
      }
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="tab-bar-row flex items-center"
  class:tab-bar-row-capsule={isCapsuleMode}
  style="
    padding-left: {platform.isMobile ? 'env(safe-area-inset-left)' : needsTrafficLightPad ? 'env(titlebar-area-x, 78px)' : '0px'};
  "
>
{#if needsTrafficLightPad && projectStore.isOpen}
  <button
    type="button"
    class="topbar-sidebar-toggle"
    data-testid="topbar-sidebar-toggle"
    title={t('sidebar.showSidebar')}
    aria-label={t('sidebar.showSidebar')}
    onclick={() => uiStore.toggleSidebar()}
  >
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M6 2.5v11" />
    </svg>
  </button>
{/if}
<div
  bind:this={barEl}
  class="tab-bar flex items-center overflow-x-auto"
  class:tab-bar-capsule={isCapsuleMode}
  data-testid="tab-bar"
  data-tauri-drag-region
  role="tablist"
  tabindex="-1"
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
  style="flex: 1 1 auto; min-width: 0; height: 100%;"
>
  {#each paneTabs as tab, i (tab.id)}
    <div
      class="tab-item group relative flex items-center shrink-0 cursor-pointer"
      class:tab-capsule={isCapsuleMode}
      class:tab-pill={!isCapsuleMode}
      class:tab-active={tab.id === paneActiveTabId}
      class:drop-before={dropIndex === i}
      class:drop-after={dropIndex === paneTabs.length && i === paneTabs.length - 1}
      data-testid="tab-{tab.fileName}"
      role="tab"
      tabindex="0"
      aria-selected={tab.id === paneActiveTabId}
      draggable={platform.rowDragAvailable ? 'true' : 'false'}
      ondragstart={(e) => handleDragStart(e, tab.id)}
      ondragend={handleDragEnd}
      onclick={() => handleTabClick(tab.id)}
      onkeydown={(e) => handleTabKeydown(e, tab.id)}
      onauxclick={(e) => handleAuxClick(e, tab.id)}
    >
      {#if tab.isDirty}
        <span
          class="dirty-dot"
          title={t('tab.unsaved')}
        ></span>
      {/if}
      {#if isCapsuleMode}
        <svg class="capsule-book-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 3.5A1.5 1.5 0 0 1 3.5 2H8v11.5H3.5A1.5 1.5 0 0 0 2 15V3.5z" />
          <path d="M14 3.5A1.5 1.5 0 0 0 12.5 2H8v11.5h4.5A1.5 1.5 0 0 1 14 15V3.5z" />
        </svg>
        {#if projectStore.dirPath}
          <span class="capsule-book">{bookTitle}</span>
          <span class="capsule-sep" aria-hidden="true">·</span>
        {/if}
        <span class="capsule-chapter">{stripProseExt(tab.fileName)}</span>
      {:else}
        <span>{stripProseExt(tab.fileName)}</span>
      {/if}
      <button
        type="button"
        class="close-btn flex items-center justify-center rounded-sm cursor-pointer"
        data-testid="tab-close-{tab.fileName}"
        onclick={(e: MouseEvent) => handleCloseTab(e, tab.id)}
        title={t('tab.close')}
        aria-label="{t('tab.close')} {tab.fileName}"
      >
        &#x2715;
      </button>
    </div>
  {/each}
</div>
  {#if paneTabs.length > 0}
    <div class="share-slot" class:share-slot-capsule={isCapsuleMode}>
      {#if !platform.touchShell}
        <ProjectSyncButton />
      {/if}
      <EditorShareMenu paneId={effectivePaneId} />
    </div>
  {/if}
</div>

<style>
  .tab-bar-row {
    position: relative;
    height: 2.5rem;
    background: var(--novelist-editor-chrome-bg, var(--novelist-desk-bg, var(--novelist-bg)));
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
    -webkit-app-region: drag;
  }
  .tab-bar-row-capsule {
    border-bottom: 1px solid transparent;
  }
  .topbar-sidebar-toggle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    margin-left: 6px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    flex-shrink: 0;
    -webkit-app-region: no-drag;
    transition: background 100ms, color 100ms;
  }
  .topbar-sidebar-toggle:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-text);
  }
  .tab-bar {
    scrollbar-width: none;
    -ms-overflow-style: none;
    gap: 4px;
    padding: 0 8px;
  }
  .tab-bar-capsule {
    justify-content: center;
    padding: 0 120px;
  }
  .tab-bar::-webkit-scrollbar {
    display: none;
  }
  .share-slot {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
    padding: 0 8px;
    position: relative;
    -webkit-app-region: no-drag;
  }
  .share-slot-capsule {
    position: absolute;
    right: 8px;
    top: 0;
    bottom: 0;
  }
  .tab-item {
    -webkit-app-region: no-drag;
    white-space: nowrap;
    letter-spacing: 0.01em;
    transition: color 0.15s ease, background 0.15s ease, border-color 0.15s ease;
  }
  .tab-pill {
    height: 28px;
    padding: 0 10px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--novelist-text-tertiary);
    font-size: 0.78rem;
  }
  .tab-pill.tab-active {
    background: var(--novelist-sheet-bg, var(--novelist-bg));
    border-color: var(--novelist-border);
    color: var(--novelist-text);
    box-shadow: 0 1px 2px rgba(26, 25, 23, 0.04);
  }
  .tab-pill:hover:not(.tab-active) {
    background: color-mix(in srgb, var(--novelist-sheet-bg, var(--novelist-bg)) 55%, transparent);
    color: var(--novelist-text-secondary);
  }
  .tab-capsule {
    height: 26px;
    max-width: min(520px, 100%);
    padding: 0 10px 0 11px;
    gap: 6px;
    border-radius: 7px;
    background: var(--novelist-sheet-bg, var(--novelist-bg));
    border: 1px solid var(--novelist-border);
    box-shadow: 0 1px 2px rgba(26, 25, 23, 0.05);
    color: var(--novelist-text);
    font-size: 12.5px;
    line-height: 1;
  }
  .capsule-book-icon {
    flex-shrink: 0;
    color: var(--novelist-text-secondary);
  }
  .capsule-book {
    color: var(--novelist-text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 180px;
  }
  .capsule-sep {
    color: var(--novelist-text-tertiary);
    flex-shrink: 0;
  }
  .capsule-chapter {
    font-weight: 500;
    color: var(--novelist-text);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dirty-dot {
    display: inline-block;
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--novelist-accent);
    margin-right: 2px;
    opacity: 0.85;
    flex-shrink: 0;
  }
  .close-btn {
    padding: 0;
    border: none;
    background: transparent;
    margin-left: 4px;
    width: 14px;
    height: 14px;
    font-size: 0.6rem;
    line-height: 1;
    color: var(--novelist-text-tertiary);
    opacity: 0;
    transition: opacity 0.12s ease, background 0.12s ease;
  }
  .tab-capsule .close-btn {
    margin-left: 2px;
  }
  .tab-item:hover .close-btn {
    opacity: 0.55;
  }
  /* Keyboard users see the close button once the tab or the button has focus. */
  .tab-item:focus-within .close-btn {
    opacity: 0.55;
  }
  .tab-item .close-btn:focus-visible {
    opacity: 1;
    outline: 1px solid var(--novelist-accent);
  }
  .tab-item .close-btn:hover {
    opacity: 1;
    background: var(--novelist-bg-tertiary);
  }
  .tab-active:hover {
    color: var(--novelist-text);
  }
  /* Tab drag insertion caret. */
  .tab-item.drop-before {
    box-shadow: inset 2px 0 0 0 var(--novelist-accent);
  }
  .tab-item.drop-after {
    box-shadow: inset -2px 0 0 0 var(--novelist-accent);
  }
  /* No hover on touch: keep the close button visible. */
  @media (hover: none) {
    .close-btn {
      opacity: 0.5;
    }
  }
  @media (pointer: coarse) {
    .tab-bar-row {
      height: var(--novelist-touch-target);
    }
    .tab-bar {
      overflow-y: hidden;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior-x: contain;
    }
    .tab-item {
      -webkit-touch-callout: none;
      -webkit-user-select: none;
      user-select: none;
    }
    /* The pill keeps its size; the tab takes taps over the full bar height. */
    .tab-item::before {
      content: '';
      position: absolute;
      inset: -9px 0;
    }
    .close-btn {
      position: relative;
      z-index: 1;
      width: var(--novelist-touch-target);
      height: var(--novelist-touch-target);
      margin-left: 0;
      margin-right: -0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
