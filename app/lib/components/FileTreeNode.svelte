<script lang="ts">
  import { projectStore, type FileNode } from '$lib/stores/project.svelte';
  import { tabsStore } from '$lib/stores/tabs.svelte';
  import { fileMetaStore, formatRelativeTime } from '$lib/stores/file-meta.svelte';
  import { formatCompactWordCount } from '$lib/stores/book-meta.svelte';
  import { i18n, t } from '$lib/i18n';
  import { platform } from '$lib/stores/platform.svelte';
  import { longPress, type LongPressEvent } from '$lib/actions/long-press';
  // Self-import replaces <svelte:self> (deprecated in Svelte 5).
  import FileTreeNode from './FileTreeNode.svelte';

  interface Props {
    node: FileNode;
    depth: number;
    onContextMenu: (e: MouseEvent, node: FileNode) => void;
    /** Touch/pen long-press: same menu as `onContextMenu`. */
    onLongPress: (e: LongPressEvent, node: FileNode) => void;
    onSelect: (e: MouseEvent, node: FileNode) => void;
    onFileOpen: (node: FileNode) => void | Promise<void>;
    onRenameRequest: (node: FileNode) => void;
    onDragStart: (e: DragEvent, node: FileNode) => void;
    onDragOver: (e: DragEvent, node: FileNode) => void;
    onDragLeave: (e: DragEvent, node: FileNode) => void;
    onDrop: (e: DragEvent, node: FileNode) => void | Promise<void>;
    isTextFile: (name: string) => boolean;
    selectedPaths: string[];
    renamingPath?: string | null;
    renameValue?: string;
    onRenameInput?: (value: string) => void;
    onRenameKeydown?: (e: KeyboardEvent) => void;
    onRenameBlur?: () => void | Promise<void>;
  }

  let {
    node,
    depth,
    onContextMenu,
    onLongPress,
    onSelect,
    onFileOpen,
    onRenameRequest,
    onDragStart,
    onDragOver,
    onDragLeave,
    onDrop,
    isTextFile,
    selectedPaths,
    renamingPath = null,
    renameValue = '',
    onRenameInput,
    onRenameKeydown,
    onRenameBlur,
  }: Props = $props();

  // Sort using the project-wide sort mode (folders-first is handled by compareByMode).
  function sortChildren(children: FileNode[]): FileNode[] {
    return [...children].sort(projectStore.compareNodes);
  }

  async function toggleFolder() {
    if (node.expanded) projectStore.collapseFolder(node.path);
    else await projectStore.expandFolder(node.path);
  }

  const dirIndentPx = $derived(depth * 14 + 8);
  const fileIndentPx = $derived(depth * 14 + 31);
  const isProse = $derived(!node.is_dir && /\.(md|markdown|txt)$/i.test(node.name));
  // iOS lifts a draggable element on long-press, which would steal the
  // long-press menu; touch moves go through the menu's "Move to…" instead.
  // A trackpad has no long-press, so it drags as on the desktop.
  const rowDraggable = $derived(platform.rowDragAvailable ? 'true' : 'false');

  // Right-aligned compact word count ("942" / "1.5k") with full tooltip ("2,233 字 · 8 分钟前").
  const wordCount = $derived(fileMetaStore.showFileMeta ? fileMetaStore.wordCounts[node.path] : undefined);
  const editedAt = $derived(
    fileMetaStore.showFileMeta
      ? Math.max(fileMetaStore.savedAt[node.path] ?? 0, node.mtime ?? 0) || undefined
      : undefined,
  );
  const metaText = $derived.by(() => {
    if (!fileMetaStore.showFileMeta) return '';
    const parts: string[] = [];
    if (wordCount !== undefined) {
      parts.push(t('sidebar.fileMeta.words', { count: wordCount.toLocaleString(i18n.locale) }));
    }
    if (editedAt !== undefined) {
      parts.push(formatRelativeTime(editedAt, i18n.locale, fileMetaStore.now, t('sidebar.fileMeta.justNow')));
    }
    return parts.join(' · ');
  });
  const compactCount = $derived(
    fileMetaStore.showFileMeta && wordCount !== undefined ? formatCompactWordCount(wordCount) : '',
  );
  const unsaved = $derived(tabsStore.allTabs.some((tab) => tab.filePath === node.path && tab.isDirty));
  const selected = $derived(selectedPaths.includes(node.path));
  let renameInputEl = $state<HTMLInputElement | null>(null);

  $effect(() => {
    if (renamingPath !== node.path || !renameInputEl) return;
    const input = renameInputEl;
    input.focus();
    const dotIdx = node.name.lastIndexOf('.');
    input.setSelectionRange(0, node.is_dir ? node.name.length : (dotIdx > 0 ? dotIdx : node.name.length));
  });
</script>

{#if renamingPath === node.path}
  <div class="tree-input-row" style="padding-left: {node.is_dir ? dirIndentPx : fileIndentPx}px;">
    <input
      bind:this={renameInputEl}
      value={renameValue}
      oninput={(e) => onRenameInput?.((e.target as HTMLInputElement).value)}
      onkeydown={(e) => onRenameKeydown?.(e)}
      onblur={() => onRenameBlur?.()}
      class="tree-input"
      data-testid="sidebar-input"
    />
  </div>
{:else if node.is_dir}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div
    role="treeitem"
    aria-expanded={node.expanded}
    aria-selected={selected}
    tabindex="0"
    class="tree-row tree-dir"
    class:tree-row-selected={selected}
    class:drag-over={node.dragOver}
    class:drop-before={node.dropPosition === 'before'}
    class:drop-after={node.dropPosition === 'after'}
    class:tree-row-wrap={projectStore.wrapFileNames}
    style="padding-left: {dirIndentPx}px;"
    data-testid="sidebar-folder-{node.name}"
    data-tree-path={node.path}
    oncontextmenu={(e) => onContextMenu(e, node)}
    use:longPress={{ onLongPress: (e) => onLongPress(e, node) }}
    ondragover={(e) => onDragOver(e, node)}
    ondragleave={(e) => onDragLeave(e, node)}
    ondrop={(e) => onDrop(e, node)}
    draggable={rowDraggable}
    ondragstart={(e) => onDragStart(e, node)}
    onclick={(e) => {
      // Single click on the row toggles folder; the chevron stops propagation
      // so it doesn't double-fire there. Dblclick fires after click — Esc /
      // blur during the in-flight expand is fine because rename overwrites it.
      const target = e.target as HTMLElement;
      if (target.closest('.tree-chevron')) return;
      onSelect(e, node);
      if (e.shiftKey || e.metaKey || e.ctrlKey) return;
      toggleFolder();
    }}
    ondblclick={(e) => { e.preventDefault(); onRenameRequest(node); }}
    onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFolder(); } }}
  >
    <button
      class="tree-chevron"
      aria-label={node.expanded ? 'Collapse' : 'Expand'}
      onclick={(e) => { e.stopPropagation(); toggleFolder(); }}
      ondblclick={(e) => e.stopPropagation()}
    >
      <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2">
        <path d={node.expanded ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
      </svg>
    </button>
    <svg class="tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
      <path d="M2 4h4l2 2h6v7H2z" />
    </svg>
    <span class="tree-name">{node.name}</span>
  </div>

  {#if node.expanded && node.children}
    {#each sortChildren(node.children) as child (child.path)}
      <FileTreeNode
        node={child}
        depth={depth + 1}
        {onContextMenu}
        {onLongPress}
        {onSelect}
        {onFileOpen}
        {onRenameRequest}
        {onDragStart}
        {onDragOver}
        {onDragLeave}
        {onDrop}
        {isTextFile}
        {selectedPaths}
        {renamingPath}
        {renameValue}
        {onRenameInput}
        {onRenameKeydown}
        {onRenameBlur}
      />
    {/each}
  {/if}
{:else if isTextFile(node.name)}
  <button
    role="treeitem"
    aria-selected={selected}
    class="tree-row tree-file"
    class:tree-file-active={tabsStore.activeTab?.filePath === node.path}
    class:tree-row-selected={selected}
    class:drop-before={node.dropPosition === 'before'}
    class:drop-after={node.dropPosition === 'after'}
    class:tree-row-wrap={projectStore.wrapFileNames}
    style="padding-left: {fileIndentPx}px;"
    data-testid="sidebar-file-{node.name}"
    data-tree-path={node.path}
    draggable={rowDraggable}
    ondragstart={(e) => onDragStart(e, node)}
    ondragover={(e) => onDragOver(e, node)}
    ondragleave={(e) => onDragLeave(e, node)}
    ondrop={(e) => onDrop(e, node)}
    onclick={(e) => {
      onSelect(e, node);
      if (!e.shiftKey && !e.metaKey && !e.ctrlKey) onFileOpen(node);
    }}
    ondblclick={(e) => { e.preventDefault(); onRenameRequest(node); }}
    oncontextmenu={(e) => onContextMenu(e, node)}
    use:longPress={{ onLongPress: (e) => onLongPress(e, node) }}
  >
    <svg class="tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </svg>
    <span class="tree-name">{node.name.replace(/\.(md|markdown|txt|json|jsonl|csv)$/i, '')}</span>
    {#if unsaved}
      <span class="tree-dirty-dot" title={t('sidebar.fileMeta.unsaved')} aria-label={t('sidebar.fileMeta.unsaved')}></span>
    {/if}
    {#if compactCount}
      <span class="tree-word-count" data-testid="sidebar-row-meta" title={metaText}>{compactCount}</span>
    {/if}
    {#if !isProse}
      <span class="tree-ext">.{node.name.split('.').pop()}</span>
    {/if}
  </button>
{:else}
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    role="treeitem"
    aria-selected={selected}
    tabindex="-1"
    class="tree-row tree-file tree-disabled"
    class:tree-row-selected={selected}
    class:drop-before={node.dropPosition === 'before'}
    class:drop-after={node.dropPosition === 'after'}
    class:tree-row-wrap={projectStore.wrapFileNames}
    style="padding-left: {fileIndentPx}px;"
    data-tree-path={node.path}
    draggable={rowDraggable}
    ondragstart={(e) => onDragStart(e, node)}
    ondragover={(e) => onDragOver(e, node)}
    ondragleave={(e) => onDragLeave(e, node)}
    ondrop={(e) => onDrop(e, node)}
    oncontextmenu={(e) => onContextMenu(e, node)}
    ondblclick={(e) => { e.preventDefault(); onRenameRequest(node); }}
    use:longPress={{ onLongPress: (e) => onLongPress(e, node) }}
  >
    <svg class="tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">
      <path d="M4 2h5l3 3v9H4z" />
      <path d="M9 2v3h3" />
    </svg>
    <span class="tree-name">{node.name}</span>
  </div>
{/if}

<style>
  .tree-row {
    display: flex;
    align-items: center;
    width: 100%;
    margin: 2px 0;
    min-height: 33px;
    padding-top: 5.5px;
    padding-bottom: 5.5px;
    padding-right: 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: var(--novelist-sidebar-text);
    font-family: var(--novelist-sidebar-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: var(--novelist-sidebar-file-font-size, 14px);
    line-height: var(--novelist-sidebar-file-line-height, 1.5);
    text-align: left;
    cursor: pointer;
    transition: background 80ms;
    white-space: nowrap;
    overflow: hidden;
    gap: 7px;
  }
  .tree-input-row {
    padding-top: 2px;
    padding-bottom: 2px;
    padding-right: 6px;
  }
  .tree-input {
    width: 100%;
    padding: 4px 8px;
    border: 1px solid var(--novelist-accent);
    border-radius: 5px;
    background: var(--novelist-bg);
    color: var(--novelist-text);
    font-size: var(--novelist-sidebar-file-font-size, 14px);
    line-height: var(--novelist-sidebar-file-line-height, 1.35);
    outline: none;
    font-family: var(--novelist-sidebar-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  }
  .tree-row-wrap {
    align-items: flex-start;
    white-space: normal;
    min-height: 32px;
  }
  .tree-row:hover { background: var(--novelist-sidebar-hover); }
  .tree-row:focus-visible {
    outline: 1px solid var(--novelist-accent);
    outline-offset: -1px;
  }
  .tree-dir {
    cursor: default;
    color: var(--novelist-text-secondary);
    user-select: none;
  }
  .tree-chevron {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    flex-shrink: 0;
  }
  .tree-chevron:hover { color: var(--novelist-text); }
  .tree-icon { flex-shrink: 0; opacity: 0.42; }
  .tree-row-selected {
    background: var(--novelist-sidebar-active) !important;
    color: var(--novelist-text);
  }
  .tree-file-active {
    background: color-mix(in srgb, var(--novelist-accent) 8%, var(--novelist-sidebar-bg));
    color: var(--novelist-accent);
    font-weight: 500;
  }
  .tree-file-active .tree-icon { opacity: 0.82; }
  .tree-disabled { cursor: default; opacity: 0.35; }
  .tree-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    font-family: inherit;
    letter-spacing: 0.025em;
  }
  .tree-row-wrap .tree-name {
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .tree-word-count {
    margin-left: auto;
    padding-left: 12px;
    font-size: 11.5px;
    font-weight: 400;
    letter-spacing: 0;
    color: var(--novelist-text-tertiary);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }
  .tree-file-active .tree-word-count {
    color: color-mix(in srgb, var(--novelist-accent) 75%, var(--novelist-text-tertiary));
  }
  .tree-dirty-dot {
    flex-shrink: 0;
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--novelist-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--novelist-accent) 18%, transparent);
  }
  .tree-ext {
    color: var(--novelist-text-tertiary, var(--novelist-text-secondary));
    font-size: 12px;
    flex-shrink: 0;
    font-family: inherit;
  }
  .tree-row-wrap .tree-ext {
    padding-top: 2px;
  }
  .drag-over {
    background: color-mix(in srgb, var(--novelist-accent) 18%, transparent) !important;
    outline: 1px dashed var(--novelist-accent);
    outline-offset: -1px;
  }
  .drop-before {
    box-shadow: inset 0 2px 0 0 var(--novelist-accent);
  }
  .drop-after {
    box-shadow: inset 0 -2px 0 0 var(--novelist-accent);
  }
  @media (pointer: coarse) {
    /* Rows are chrome: no text selection / iOS callout on long-press. */
    .tree-row {
      min-height: 44px;
      -webkit-touch-callout: none;
      -webkit-user-select: none;
      user-select: none;
    }
    /* ≥16px keeps iOS from zooming the page when the rename input gains focus. */
    .tree-input {
      font-size: max(16px, var(--novelist-sidebar-file-font-size, 14px));
    }
  }
</style>
