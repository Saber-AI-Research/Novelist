<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import X from '@lucide/svelte/icons/x';
  import { open } from '@tauri-apps/plugin-dialog';
  import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
  // First-paint critical shell: keep these static.
  import Sidebar from '$lib/components/Sidebar.svelte';
  import EditorPane, { type PaneMetrics } from '$lib/components/EditorPane.svelte';
  import StatusBar from '$lib/components/StatusBar.svelte';
  import Welcome from '$lib/components/Welcome.svelte';
  import ErrorBoundary from '$lib/components/ErrorBoundary.svelte';
  // Everything else is dynamic-imported at the point of use so CodeMirror,
  // canvas/kanban/mindmap, modal dialogs, and right-panel components stay
  // out of the initial JS chunk.
  const loadEditor = () => import('$lib/components/Editor.svelte');
  const loadZenMode = () => import('$lib/components/ZenMode.svelte');
  const loadConflictDialog = () => import('$lib/components/ConflictDialog.svelte');
  const loadUnsavedChangesDialog = () => import('$lib/components/UnsavedChangesDialog.svelte');
  const loadCommandPalette = () => import('$lib/components/CommandPalette.svelte');
  const loadMoveFilePalette = () => import('$lib/components/MoveFilePalette.svelte');
  const loadExportDialog = () => import('$lib/components/ExportDialog.svelte');
  const loadSettings = () => import('$lib/components/Settings.svelte');
  const loadProjectSearch = () => import('$lib/components/ProjectSearch.svelte');
  const loadNewProjectDialog = () => import('$lib/components/NewProjectDialog.svelte');
  const loadLiteraryImportDialog = () => import('$lib/components/LiteraryImportDialog.svelte');
  const loadTranslationImportDialog = () => import('$lib/components/TranslationImportDialog.svelte');
  const loadMindmapOverlay = () => import('$lib/components/MindmapOverlay.svelte');
  const loadOutline = () => import('$lib/components/Outline.svelte');
  const loadDraftNote = () => import('$lib/components/DraftNote.svelte');
  const loadSnapshotPanel = () => import('$lib/components/SnapshotPanel.svelte');
  const loadStatsPanel = () => import('$lib/components/StatsPanel.svelte');
  const loadTemplatePanel = () => import('$lib/components/TemplatePanel.svelte');
  const loadLiteraryStudyPanel = () => import('$lib/components/LiteraryStudyPanel.svelte');
  const loadPluginPanel = () => import('$lib/components/PluginPanel.svelte');
  const loadAiTalkPanel = () => import('$lib/components/AiTalkPanel.svelte');
  const loadUpdateProgressModal = () => import('$lib/components/UpdateProgressModal.svelte');
  const loadUpdateAvailableBanner = () => import('$lib/components/UpdateAvailableBanner.svelte');
  // Touch shell chrome (mobile + phone-narrow desktop windows) stays out of
  // the desktop first-paint chunk.
  const loadMobileToolbar = () => import('$lib/components/MobileToolbar.svelte');
  const loadMobilePanelBar = () => import('$lib/components/MobilePanelBar.svelte');
  const loadFormatToolbar = () => import('$lib/components/FormatToolbar.svelte');
  import type { PanelBarEntry } from '$lib/components/MobilePanelBar.svelte';
  import { OPEN_MOVE_PALETTE_EVENT, type OpenMovePaletteDetail } from '$lib/components/move-file-palette';
  import { platform } from '$lib/stores/platform.svelte';
  import { pickAndStageFile } from '$lib/services/mobile-files';
  import { createOpenedDocuments, type StagedDocument } from '$lib/services/opened-documents';
  import { dismissTopBackLayer } from '$lib/services/back-layers';
  import { focusOpenedEditor } from '$lib/editor/focus-after-open';
  import { updaterState } from '$lib/stores/updater-state.svelte';
  import { consumeWindowSeed } from '$lib/services/cli-open';
  import {
    ensureLiteraryPluginReady,
    isLiteraryStudyProject,
  } from '$lib/services/literary-study';
  import {
    ensureBookTranslationPluginReady,
    isBookTranslationProject,
  } from '$lib/services/book-translation';
  import { ProjectOpenOwner } from '$lib/services/project-open-owner';
  import { ProjectWatcherOwner } from '$lib/services/project-watcher-owner';
  import type { TemplateFileSummary } from '$lib/ipc/commands';
  import { extensionStore } from '$lib/stores/extensions.svelte';
  import { uiStore, type RightPanel } from '$lib/stores/ui.svelte';
  import { projectStore } from '$lib/stores/project.svelte';
  import { tabsStore, getEditorView } from '$lib/stores/tabs.svelte';
  import { commands } from '$lib/ipc/commands';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { startupMark, startupReport } from '$lib/utils/startup-timing';
  import { moveSection } from '$lib/editor/section-move';
  import { createEditorContextMenu } from '$lib/composables/editor-context-menu.svelte';
  import { rootScale } from '$lib/editor/root-scale';
  import * as fmt from '$lib/editor/formatting';
  import { makeResizeHandler } from '$lib/utils/resize-drag';
  import { layoutRightPanels } from '$lib/utils/panel-layout';
  import { clampToViewport } from '$lib/actions/clamp-to-viewport';
  import { handleTitlebarDrag } from '$lib/utils/window-drag';
  import { useWindowTitle } from '$lib/composables/window-title.svelte';
  import { promptGoToLine } from '$lib/utils/go-to-line';
  import { pathBasename, pathDirname, pathJoin, pathStartsWithChild } from '$lib/utils/path';
  import { normalizeSafeProjectRelativePath } from '$lib/services/plugin-file-protocol';
  import { isScratchFile } from '$lib/utils/scratch';
  import { BLOCK_TRANSFORM_COMMANDS, registerAppCommands } from '$lib/app-commands';
  import { wireAppEvents } from '$lib/composables/app-events.svelte';
  import { wireMenuEvents } from '$lib/composables/menu-events.svelte';
  import { useMenuSync } from '$lib/composables/menu-sync.svelte';
  import { useAppLifecycle } from '$lib/composables/app-lifecycle.svelte';
  import { initScrollAutoHide } from '$lib/actions/auto-hide-scroll';
  import { unsavedPromptState, resolveUnsavedPrompt } from '$lib/composables/unsaved-prompt.svelte';
  import { handleKeepMine, handleLoadTheirs } from '$lib/conflict-handlers';
  import { createAutoSave } from '$lib/services/autosave';
  import { createKeydownHandler } from '$lib/composables/app-shortcuts.svelte';
  import { createCloseTab } from '$lib/composables/close-tab.svelte';
  import { createScratchFile, createNewFileInProject, executeTemplate, requestSaveCurrentAsTemplate } from '$lib/services/new-file';
  import { deleteEntries } from '$lib/services/file-deletion';
  import { shortcutsStore, initShortcutsI18n, formatShortcut } from '$lib/stores/shortcuts.svelte';
  import { t } from '$lib/i18n';
  import type { HeadingItem } from '$lib/editor/outline';
  import type { EditorView } from '@codemirror/view';

  // Per-pane editor metrics, keyed by pane id. Each EditorPane pushes its
  // word-count / cursor / headings / editor-ref up via onmetrics; the status
  // bar and outline read whichever pane is active.
  //
  // `handlePaneMetrics` is called FROM an EditorPane $effect, so we must read
  // the previous `paneMetrics` untracked — otherwise that effect would gain a
  // dependency on the very state it writes and loop forever.
  let paneMetrics = $state<Record<string, PaneMetrics>>({});
  function handlePaneMetrics(paneId: string, m: PaneMetrics) {
    paneMetrics = { ...untrack(() => paneMetrics), [paneId]: m };
  }
  // Drop metrics for panes that no longer exist (closed columns). Depends only
  // on `panes`; the paneMetrics read/write is untracked so this never self-loops.
  $effect(() => {
    const ids = new Set(tabsStore.panes.map(p => p.id));
    untrack(() => {
      const stale = Object.keys(paneMetrics).filter(id => !ids.has(id));
      if (stale.length) {
        const next = { ...paneMetrics };
        for (const id of stale) delete next[id];
        paneMetrics = next;
      }
    });
  });

  // Zen mode renders a single (pane-1) editor; keep its word count locally.
  let zenWordCount = $state(0);
  // ...and its ref: the pane editors are unmounted while Zen is on, so save,
  // rename and go-to-line must target this one.
  let zenEditorRef = $state<PaneMetrics['editorRef']>(undefined);

  // Status bar reflects the active pane.
  let activeMetrics = $derived(paneMetrics[tabsStore.activePaneId]);
  let wordCount = $derived(activeMetrics?.wordCount ?? 0);
  let cursorLine = $derived(activeMetrics?.cursorLine ?? 1);
  let cursorCol = $derived(activeMetrics?.cursorCol ?? 1);
  let headings = $derived(activeMetrics?.headings ?? []);
  let activeEditorRef = $derived(uiStore.zenMode ? zenEditorRef : activeMetrics?.editorRef);
  // Focus inside a CodeMirror editor drives the touch format bar (and hides
  // the panel bar on phones while typing).
  let editorFocused = $state(false);

  let paletteOpen = $state(false);
  let movePaletteOpen = $state(false);
  /** Explicit entry to move (sidebar "Move to…"); null moves the active tab. */
  let movePaletteSource = $state<string | null>(null);
  let exportDialogOpen = $state(false);
  let mindmapOverlayOpen = $state(false);
  let projectSearchOpen = $state(false);
  let newProjectDialogOpen = $state(false);
  let translationImportDialogOpen = $state(false);
  let literaryImportDialogOpen = $state(false);
  let literaryImportMode = $state<'create' | 'replace'>('create');
  /** An EPUB another app handed over; preselected when the dialog opens. */
  let literaryImportSource = $state<StagedDocument | null>(null);
  let operationError = $state<string | null>(null);
  // Opening the template dialog from outside TemplatePanel (e.g. from the
  // command palette) — the panel consumes this object then calls back to clear.
  let templateDialogRequest = $state<{ id: string | null; prefill?: { name?: string; body?: string } } | null>(null);

  // Drag state flags — kept here so the template can bind cursor styles etc.
  let isDraggingSplit = $state(false);
  let isDraggingLeftSidebar = $state(false);
  let isDraggingRightPanel = $state(false);
  let splitContainerRef: HTMLDivElement | undefined = $state(undefined);

  // Column flex grow factor for pane `i`. The 2-pane case keeps using the
  // persisted `splitRatio`; N>2 columns use session-only weights in the store.
  function paneFlex(i: number): number {
    if (tabsStore.panes.length === 2) {
      return i === 0 ? uiStore.splitRatio : 1 - uiStore.splitRatio;
    }
    return tabsStore.paneSizes[i] ?? 1;
  }

  // Divider `i` sits between columns i-1 and i and redistributes width between
  // them. Returns a fresh pointerdown handler bound to that divider index.
  function startDividerDrag(i: number) {
    return makeResizeHandler({
      shouldStart: () => tabsStore.panes.length > 1,
      setDragging: (v) => { isDraggingSplit = v; },
      init: () => ({
        rect: splitContainerRef!.getBoundingClientRect(),
        sizes: [...tabsStore.paneSizes],
      }),
      onMove: (ev, s) => {
        if (!splitContainerRef) return;
        const px = (ev.clientX - s.rect.left) / s.rect.width;
        if (tabsStore.panes.length === 2) {
          uiStore.setSplitRatio(px);
          return;
        }
        const left = i - 1, right = i;
        const total = s.sizes.reduce((a, b) => a + b, 0) || 1;
        const beforeFrac = s.sizes.slice(0, left).reduce((a, b) => a + b, 0) / total;
        const pair = s.sizes[left] + s.sizes[right];
        const pairFrac = pair / total;
        const MINF = 0.1;
        let leftFrac = Math.max(MINF, Math.min(pairFrac - MINF, px - beforeFrac));
        const leftWeight = (leftFrac / pairFrac) * pair;
        const next = [...s.sizes];
        next[left] = leftWeight;
        next[right] = pair - leftWeight;
        tabsStore.paneSizes = next;
      },
    });
  }

  const startLeftSidebarDrag = makeResizeHandler({
    setDragging: (v) => { isDraggingLeftSidebar = v; },
    init: (e) => ({ x: e.clientX, w: uiStore.sidebarWidth }),
    onMove: (ev, s) => uiStore.setSidebarWidth(s.w + (ev.clientX - s.x)),
  });

  const isAiTalkRightPanel = () => !uiStore.activeRightPanel && extensionStore.activePanelId === 'ai-talk';

  const startRightPanelDrag = makeResizeHandler({
    setDragging: (v) => { isDraggingRightPanel = v; },
    init: (e) => ({
      x: e.clientX,
      w: panelChainVisible ? rightPanels.panelWidth : rightPanels.outlineWidth,
      aiTalk: isAiTalkRightPanel(),
    }),
    // Dragging left increases width (right panel grows leftward)
    onMove: (ev, s) => s.aiTalk
      ? uiStore.setAiTalkPanelWidth(s.w - (ev.clientX - s.x))
      : uiStore.setRightPanelWidth(s.w - (ev.clientX - s.x)),
  });

  let isDraggingAny = $derived(isDraggingSplit || isDraggingLeftSidebar || isDraggingRightPanel);

  // Per-pane edge drop zones live in EditorPane.svelte now.

  function clearSidebarDragState() {
    uiStore.sidebarFileDragActive = false;
    uiStore.tabDragActive = false;
  }

  // Whether any right panel content (not just toggle tabs) is visible
  let rightPanelContentVisible = $derived(
    uiStore.outlineVisible ||
    uiStore.draftVisible ||
    uiStore.snapshotVisible ||
    uiStore.statsVisible ||
    uiStore.templateVisible ||
    uiStore.literaryVisible ||
    !!extensionStore.activePanelId
  );
  let literaryProjectOpen = $derived(isLiteraryStudyProject(projectStore.config));

  $effect(() => {
    if (!literaryProjectOpen && uiStore.literaryVisible) {
      uiStore.activeRightPanel = null;
    }
  });

  let activeExtensionPanel = $derived(
    extensionStore.activePanelId
      ? extensionStore.panels.find(p => p.pluginId === extensionStore.activePanelId)
      : undefined,
  );
  // Mirrors the desktop column's priority chain (draft › … › extension).
  let panelChainVisible = $derived(
    (uiStore.draftVisible && !!tabsStore.activeTab)
    || uiStore.snapshotVisible
    || (uiStore.statsVisible && !!(projectStore.dirPath ?? tabsStore.activeTab))
    || uiStore.templateVisible
    || (uiStore.literaryVisible && literaryProjectOpen)
    || activeExtensionPanel?.pluginId === 'ai-talk'
    || (!!activeExtensionPanel && !!tabsStore.activeTab),
  );
  // --- Touch shell: right-panel sheet + horizontal panel bar ---------------
  // Phone: every right panel (AI Talk included) is a full sheet. Tablet:
  // panels dock only while the editor keeps a useful width; otherwise they
  // overlay as a side sheet. Desktop layout keeps the docked column.
  let rightPanels = $derived(layoutRightPanels({
    layout: platform.layout,
    viewportWidth: platform.viewportWidth,
    sidebarWidth: !uiStore.sidebarIsDrawer && uiStore.sidebarVisible ? uiStore.sidebarWidth : 0,
    outlineOpen: uiStore.outlineVisible,
    panelOpen: panelChainVisible,
    outlineWidth: uiStore.rightPanelWidth,
    panelWidth: !uiStore.activeRightPanel && activeExtensionPanel?.pluginId === 'ai-talk'
      ? uiStore.aiTalkPanelWidth
      : uiStore.rightPanelWidth,
  }));
  let rightPanelAsSheet = $derived(rightPanels.asSheet);
  // Without room for both, the other panel covers a still-open outline (a
  // narrower window must not forget that the outline was open).
  let outlineDocked = $derived(uiStore.outlineVisible && (rightPanels.fitsBoth || !panelChainVisible));
  // Opening one of the two where only one fits replaces the other, whichever
  // path opened it (panel bar, shortcut, command palette, sidebar button).
  let outlineWasOpen = false;
  let panelWasOpen = false;
  $effect(() => {
    const outlineOpen = uiStore.outlineVisible;
    const panelOpen = panelChainVisible;
    const fitsBoth = rightPanels.fitsBoth;
    untrack(() => {
      if (outlineOpen && panelOpen && !fitsBoth) {
        if (!outlineWasOpen) {
          uiStore.activeRightPanel = null;
          extensionStore.activePanelId = null;
        } else if (!panelWasOpen) {
          uiStore.outlineVisible = false;
        }
      }
      outlineWasOpen = uiStore.outlineVisible;
      panelWasOpen = panelChainVisible;
    });
  });
  let sheetPanel = $derived<'chain' | 'outline' | null>(
    !rightPanelAsSheet ? null
      : panelChainVisible ? 'chain'
      : uiStore.outlineVisible ? 'outline'
      : null,
  );
  let sheetTitle = $derived.by(() => {
    if (sheetPanel === 'outline') return t('mobile.panel.outline');
    if (uiStore.draftVisible && tabsStore.activeTab) return t('mobile.panel.draft');
    if (uiStore.snapshotVisible) return t('mobile.panel.snapshots');
    if (uiStore.statsVisible) return t('mobile.panel.stats');
    if (uiStore.templateVisible) return t('mobile.panel.templates');
    if (uiStore.literaryVisible && literaryProjectOpen) return t('literaryPanel.title');
    return activeExtensionPanel?.label ?? '';
  });

  function closePanelSheet() {
    uiStore.outlineVisible = false;
    uiStore.activeRightPanel = null;
    extensionStore.activePanelId = null;
  }
  // In sheet mode one panel replaces another; docked layouts keep the
  // desktop rail semantics (outline coexists with one other panel).
  function toggleTouchOutline() {
    if (!rightPanelAsSheet) { uiStore.toggleOutline(); return; }
    const wasOpen = sheetPanel === 'outline';
    closePanelSheet();
    if (!wasOpen) uiStore.outlineVisible = true;
  }
  function toggleTouchBuiltin(panel: Exclude<RightPanel, null>) {
    if (!rightPanelAsSheet) {
      extensionStore.activePanelId = null;
      uiStore.toggleRightPanel(panel);
      return;
    }
    const wasOpen = uiStore.activeRightPanel === panel;
    closePanelSheet();
    if (!wasOpen) uiStore.activeRightPanel = panel;
  }
  function toggleTouchExtension(pluginId: string) {
    if (!rightPanelAsSheet) {
      uiStore.activeRightPanel = null;
      extensionStore.togglePanel(pluginId);
      return;
    }
    const wasOpen = extensionStore.activePanelId === pluginId;
    closePanelSheet();
    if (!wasOpen) extensionStore.openPanel(pluginId);
  }
  /**
   * Android system Back (MainActivity calls `window.__novelistBack()`): close
   * the top-most layer. `false` lets Android leave the app as usual.
   */
  function handleSystemBack(): boolean {
    if (editorCtxMenu) { closeEditorCtxMenu(); return true; }
    if (dismissTopBackLayer()) return true;
    if (paletteOpen) { paletteOpen = false; return true; }
    if (movePaletteOpen) { movePaletteOpen = false; return true; }
    if (projectSearchOpen) { projectSearchOpen = false; return true; }
    if (exportDialogOpen || newProjectDialogOpen || translationImportDialogOpen || literaryImportDialogOpen || uiStore.settingsOpen) {
      // These own their close path (unsaved-input confirmation, Settings
      // section page → section list), all bound to Escape on window.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return true;
    }
    if (mindmapOverlayOpen) { mindmapOverlayOpen = false; return true; }
    if (sheetPanel || (rightPanelAsSheet && extensionStore.activePanelId)) { closePanelSheet(); return true; }
    if (uiStore.sidebarDrawerOpen) { uiStore.closeSidebarDrawer(); return true; }
    if (uiStore.zenMode) { uiStore.toggleZen(); return true; }
    return false;
  }
  $effect(() => {
    if (!platform.isMobile) return;
    const host = window as typeof window & { __novelistBack?: () => boolean };
    host.__novelistBack = handleSystemBack;
    return () => { delete host.__novelistBack; };
  });
  // Same data-testids as the desktop rail; only one of the two renders.
  // The drawer overlays the panel area, so a chip tap dismisses it first.
  let touchPanelEntries = $derived<PanelBarEntry[]>([
    { key: 'outline', label: t('mobile.panel.outline'), testId: 'toggle-outline', active: rightPanelAsSheet ? sheetPanel === 'outline' : uiStore.outlineVisible, onSelect: toggleTouchOutline },
    { key: 'draft', label: t('mobile.panel.draft'), testId: 'toggle-draft', active: uiStore.draftVisible, onSelect: () => toggleTouchBuiltin('draft') },
    { key: 'snapshot', label: t('mobile.panel.snapshots'), testId: 'toggle-snapshot', active: uiStore.snapshotVisible, onSelect: () => toggleTouchBuiltin('snapshot') },
    { key: 'stats', label: t('mobile.panel.stats'), testId: 'toggle-stats', active: uiStore.statsVisible, onSelect: () => toggleTouchBuiltin('stats') },
    { key: 'template', label: t('mobile.panel.templates'), testId: 'toggle-template', active: uiStore.templateVisible, onSelect: () => toggleTouchBuiltin('template') },
    ...(literaryProjectOpen
      ? [{ key: 'literary', label: t('literaryPanel.shortTitle'), testId: 'toggle-literary-study', active: uiStore.literaryVisible, onSelect: () => toggleTouchBuiltin('literary') }]
      : []),
    ...extensionStore.panels.filter(p => p.pluginId !== 'mindmap').map((panel) => ({
      key: `panel-${panel.pluginId}`,
      label: panel.label,
      testId: `panel-toggle-${panel.pluginId}`,
      active: extensionStore.activePanelId === panel.pluginId,
      onSelect: () => toggleTouchExtension(panel.pluginId),
    })),
    { key: 'mindmap', label: t('mobile.panel.mindmap'), testId: 'mobile-panel-mindmap', active: mindmapOverlayOpen, onSelect: () => { mindmapOverlayOpen = !mindmapOverlayOpen; } },
  ].map((entry) => ({
    ...entry,
    onSelect: () => {
      uiStore.closeSidebarDrawer();
      entry.onSelect();
    },
  })));
  let showFormatBar = $derived(
    platform.touchShell && !!activeEditorRef && (editorFocused || platform.layout !== 'phone'),
  );
  // Phones hide the panel bar while typing so the editor keeps its rows, and
  // so does a landscape iPad once its keyboard takes half the screen.
  let showPanelBar = $derived(
    platform.touchShell
      && !platform.keyboardCramped
      && !(platform.layout === 'phone' && (editorFocused || platform.keyboardOpen)),
  );

  // Opening a file from the drawer returns to the editor.
  let lastActiveTabId: string | null = null;
  $effect(() => {
    const id = tabsStore.activeTab?.id ?? null;
    untrack(() => {
      if (id !== null && id !== lastActiveTabId && uiStore.sidebarDrawerOpen) uiStore.closeSidebarDrawer();
      lastActiveTabId = id;
    });
  });
  // A docked sidebar (rotation / wider window) retires the drawer state.
  $effect(() => {
    if (!platform.sidebarDrawer) untrack(() => { uiStore.sidebarDrawerOpen = false; });
  });
  // The drawer is a modal dialog: move focus into it when it opens (unless
  // something inside, e.g. an inline rename field, already has focus).
  let sidebarDrawerEl = $state<HTMLDivElement | null>(null);
  $effect(() => {
    const el = sidebarDrawerEl;
    if (!uiStore.sidebarDrawerOpen || !el) return;
    untrack(() => {
      if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
    });
  });

  // Recent projects cache for Cmd+Number switching (Notion-style)
  import type { RecentProject } from '$lib/ipc/commands';
  let recentProjects = $state<RecentProject[]>([]);
  let projectSwitcherTrigger = $state(0);
  const projectOpenOwner = new ProjectOpenOwner();
  const projectWatcherOwner = new ProjectWatcherOwner({
    stop: () => commands.stopFileWatcher(),
    start: (projectDir) => commands.startFileWatcher(projectDir),
  });

  useWindowTitle(t);
  // Keep the native menu (labels + Open Recent) synced with the current
  // locale and recent-projects list. See menu-sync.svelte.ts.
  useMenuSync(() => recentProjects);

  // External-change conflicts awaiting the user's choice, one dialog at a time.
  let conflictQueue = $state<string[]>([]);
  let conflictDeferred = $state(false);
  function reviewExternalConflicts() { conflictDeferred = false; }
  let conflictFilePath = $derived(conflictDeferred ? null : conflictQueue[0] ?? null);
  // A postponed choice remains blocked. Tab-owned flags follow renames and
  // disappear only after resolution or an explicit discard/close of the tab.
  $effect(() => {
    const pending = [...new Set(tabsStore.allTabs.filter(tab => tab.externalConflict).map(tab => tab.filePath))];
    const ordered = [...conflictQueue.filter(path => pending.includes(path)), ...pending.filter(path => !conflictQueue.includes(path))];
    if (ordered.length !== conflictQueue.length || ordered.some((path, i) => path !== conflictQueue[i])) conflictQueue = ordered;
    if (!ordered.length && conflictDeferred) conflictDeferred = false;
  });
  // Files whose Keep mine / Load theirs is still running after the dialog closed.
  const resolvingConflicts = new Set<string>();
  async function resolveConflict(path: string, choice: (path: string) => Promise<void>) {
    resolvingConflicts.add(path);
    try { await choice(path); }
    finally { resolvingConflicts.delete(path); }
  }

  // Auto-save every dirty tab on the configured interval, but never a file
  // whose conflict is unresolved: that would overwrite the external edit
  // before the user chooses.
  const autoSave = createAutoSave({
    isBlocked: (path) => tabsStore.hasExternalConflict(path) || resolvingConflicts.has(path),
  });
  $effect(() => {
    autoSave.setInterval(uiStore.editorSettings.autoSaveMinutes);
    return () => autoSave.stop();
  });

  async function refreshRecentProjects() {
    const result = await commands.getRecentProjects();
    if (result.status === 'ok') recentProjects = result.data;
  }

  function runStartupTask(label: string, task: () => Promise<void> | void): void {
    try {
      Promise.resolve(task()).catch((e) => {
        console.error(`[startup] ${label} failed:`, e);
      });
    } catch (e) {
      console.error(`[startup] ${label} failed:`, e);
    }
  }

  function showOperationError(message: string): void {
    operationError = message;
  }

  /** Auto-save all dirty files before switching project. */
  async function autoSaveBeforeSwitch(): Promise<boolean> {
    const dirty = tabsStore.dirtyTabs;
    if (dirty.length === 0) return true;
    return tabsStore.saveAllDirty();
  }

  async function openProjectFromPath(dirPath: string) {
    await switchToProject(dirPath);
    // Documents opened from another app wait here for a project to land in.
    if (projectStore.dirPath === dirPath) void openedDocuments.projectOpened();
  }

  async function switchToProject(dirPath: string) {
    const token = projectOpenOwner.begin(dirPath, projectStore.dirPath, projectStore.generation);
    if (!token) return;
    const isCurrent = () => projectOpenOwner.isCurrent(token);
    await projectOpenOwner.run(token, async () => {
      const previousProjectDir = projectStore.dirPath;
      const previousOpenFiles = [...new Set(tabsStore.allTabs.map(tab => tab.filePath))];
      let watcherStopped = false;
      let targetWatcherStarted = false;
      let committed = false;
      try {
        if (projectStore.isOpen) {
          const saved = await autoSaveBeforeSwitch();
          if (!saved || !isCurrent()) return;
        }

        try {
          await projectStore.prepareProjectSwitch(dirPath);
        } catch {
          return;
        }
        if (!isCurrent()) return;

        projectStore.isLoading = true;
        watcherStopped = true;
        const stopped = await projectWatcherOwner.stop(isCurrent);
        if (!stopped || !isCurrent()) return;
        if (stopped.status === 'error') {
          console.error('Failed to stop file watcher:', stopped.error);
          showOperationError(t('project.watcherUnavailable'));
          return;
        }

        const configResult = await commands.detectProject(dirPath);
        if (!isCurrent() || configResult.status !== 'ok') return;
        const config = configResult.data;
        if (isLiteraryStudyProject(config)) {
          const pluginError = await ensureLiteraryPluginReady();
          if (!isCurrent()) return;
          if (pluginError) {
            showOperationError(pluginError);
            return;
          }
        }
        if (isBookTranslationProject(config)) {
          const pluginError = await ensureBookTranslationPluginReady();
          if (!isCurrent()) return;
          if (pluginError) {
            showOperationError(pluginError);
            return;
          }
        }

        // Load the per-project settings overlay BEFORE the initial listDirectory
        // so the user's saved `show_hidden_files` preference applies to the first
        // tree render. `projectStore.setProject` also kicks a load, but awaiting
        // here guarantees the preference is known before we fetch files.
        const preparedSettings = await settingsStore.prepareLoad(dirPath);
        if (!isCurrent()) return;

        const filesResult = await commands.listDirectory(
          dirPath,
          preparedSettings.effective.view.show_hidden_files,
        );
        if (!isCurrent() || filesResult.status !== 'ok') return;
        const files = filesResult.data;

        if (projectStore.isOpen) {
          const saved = await autoSaveBeforeSwitch();
          if (!saved || !isCurrent()) return;
        }

        // A project is not committed until its required watcher is live. This
        // keeps the current project intact when native watcher setup fails.
        const watchResult = await projectWatcherOwner.start(dirPath, isCurrent);
        if (!isCurrent() || !watchResult) return;
        if (watchResult.status === 'error') {
          console.error('Failed to start file watcher:', watchResult.error);
          showOperationError(t('project.watcherUnavailable'));
          return;
        }
        targetWatcherStarted = true;

        if (!projectOpenOwner.seal(token)) return;
        committed = await projectStore.setProject(dirPath, config, files, token.id, true);
        if (!committed || !isCurrent()) return;
        settingsStore.commitPrepared(preparedSettings);
        uiStore.sidebarVisible = true;
        const lastOpenFilePath = projectStore.lastOpenFilePath;
        tabsStore.closeAll({ preserveWorkspace: true });
        if (lastOpenFilePath && isCurrent()) {
          const restored = await commands.readFile(lastOpenFilePath);
          if (restored.status === 'ok' && isCurrent()) {
            tabsStore.openTab(lastOpenFilePath, restored.data);
            const registered = await commands.registerOpenFile(lastOpenFilePath);
            if (registered.status === 'error') {
              console.error('Failed to restore tracked open file:', registered.error);
              showOperationError(registered.error);
            }
          } else if (restored.status === 'error') {
            projectStore.removeWorkspacePath(lastOpenFilePath);
          }
        }
        // Compact layouts: show the file drawer when no file was restored.
        if (uiStore.sidebarIsDrawer) uiStore.sidebarDrawerOpen = !tabsStore.activeTab;

        // Track as recent project (backend persistence for next launch)
        const name = config?.project?.name || pathBasename(dirPath) || 'Untitled';
        await commands.addRecentProject(dirPath, name);

        // Keep Cmd+number mapping stable: only append truly new projects
        if (isCurrent() && !recentProjects.some(p => p.path === dirPath)) {
          recentProjects = [...recentProjects, { path: dirPath, name, last_opened: String(Math.floor(Date.now() / 1000)), pinned: false, sort_order: null }];
        }
      } finally {
        try {
          if (!committed) {
            projectStore.isLoading = false;
            if (targetWatcherStarted) {
              await projectWatcherOwner.stop(() => projectStore.dirPath !== dirPath);
            }
            if (watcherStopped && isCurrent()) {
              let restoreFailed = false;
              if (previousProjectDir) {
                const restored = await projectWatcherOwner.start(
                  previousProjectDir,
                  () => isCurrent() && projectStore.dirPath === previousProjectDir,
                );
                if (!restored || restored.status === 'error') {
                  restoreFailed = true;
                  console.error(
                    'Failed to restore previous file watcher:',
                    restored?.status === 'error' ? restored.error : 'stale restore',
                  );
                }
              }
              for (const filePath of previousOpenFiles) {
                try {
                  const registered = await commands.registerOpenFile(filePath);
                  if (registered.status === 'error') {
                    restoreFailed = true;
                    console.error('Failed to restore tracked open file:', registered.error);
                  }
                } catch (error) {
                  restoreFailed = true;
                  console.error('Failed to restore tracked open file:', error);
                }
              }
              if (restoreFailed) showOperationError(t('project.watcherUnavailable'));
            }
          }
        } finally {
          projectOpenOwner.settle(token);
        }
      }
    });
  }

  async function openImportedChapter(projectPath: string, firstChapterPath: string): Promise<boolean> {
    await openProjectFromPath(projectPath);
    if (projectStore.dirPath !== projectPath) return false;
    const generation = projectStore.generation;
    const isCurrent = () => projectStore.dirPath === projectPath && projectStore.generation === generation;
    const result = await commands.readFile(firstChapterPath);
    if (!isCurrent()) return false;
    if (result.status !== 'ok') {
      showOperationError(result.error);
      return false;
    }
    tabsStore.openTab(firstChapterPath, result.data);
    const registered = await commands.registerOpenFile(firstChapterPath);
    if (!isCurrent()) return false;
    if (registered.status === 'error') {
      showOperationError(registered.error);
      return false;
    }
    return true;
  }

  async function handleLiteraryProjectCreated(projectPath: string, firstChapterPath: string) {
    if (await openImportedChapter(projectPath, firstChapterPath)) {
      uiStore.activeRightPanel = 'literary';
    }
  }

  async function handleBookTranslationProjectCreated(projectPath: string, firstChapterPath: string) {
    await openImportedChapter(projectPath, firstChapterPath);
  }

  async function openLiteraryChapter(relativePath: string) {
    const projectPath = projectStore.dirPath;
    const normalized = normalizeSafeProjectRelativePath(relativePath);
    if (!projectPath || !normalized) return;
    const targetPath = pathJoin(projectPath, normalized);
    if (targetPath !== projectPath && !pathStartsWithChild(targetPath, projectPath)) return;
    const result = await commands.readFile(targetPath);
    if (result.status !== 'ok') {
      showOperationError(result.error);
      return;
    }
    tabsStore.openTab(targetPath, result.data);
    await commands.registerOpenFile(targetPath);
  }

  async function prepareLiteraryBookReplacement(): Promise<boolean> {
    const saved = await tabsStore.saveAllDirty();
    if (!saved) {
      showOperationError(t('literaryImport.saveBeforeReplaceFailed'));
      return false;
    }
    const literaryTabs = tabsStore.allTabs.filter((tab) =>
      tab.fileName.toLowerCase().endsWith('.litstudy'),
    );
    for (const tab of literaryTabs) {
      await tabsStore.closeTab(tab.id);
    }
    return tabsStore.allTabs.every((tab) => !tab.fileName.toLowerCase().endsWith('.litstudy'));
  }

  async function handleLiteraryBookReplaced(result: {
    resumeChapterPath: string;
    preservedChapterCount: number;
  }) {
    const projectPath = projectStore.dirPath;
    if (!projectPath) return;
    await projectStore.refreshFolder(projectPath);
    const config = await commands.detectProject(projectPath);
    if (config.status === 'error') {
      showOperationError(config.error);
      return;
    }
    projectStore.config = config.data;
    const opened = await openSingleFile(result.resumeChapterPath);
    if (!opened) {
      showOperationError(t('literaryPanel.openChapterFailed'));
      return;
    }
    uiStore.activeRightPanel = 'literary';
    window.dispatchEvent(new CustomEvent('novelist:literary-study-saved'));
  }

  async function openNewWindow() {
    if (!platform.can('multi_window')) return;
    const label = `novelist-${Date.now()}`;
    const webview = new WebviewWindow(label, {
      title: 'Novelist',
      width: 1200,
      height: 800,
      titleBarStyle: 'overlay',
      hiddenTitle: true,
    });
    webview.once('tauri://error', (e) => {
      console.error('Failed to open new window:', e);
    });
  }

  async function handleOpenDirectory() {
    // Mobile projects live in the sandboxed library (Welcome / New Project).
    if (!platform.can('pick_directory')) return;
    const selected = await open({ directory: true, multiple: false });
    if (!selected) return;
    await openProjectFromPath(selected as string);
  }

  /**
   * Open a single text file in this window, entering single-file mode if no
   * project is open. Shared by the "Open File…" command and the spawned-window
   * `#file=` seed. Returns true on success.
   */
  async function openSingleFile(filePath: string, line: number | null = null): Promise<boolean> {
    await projectOpenOwner.cancel();
    const result = await commands.readFile(filePath);
    if (result.status !== 'ok') return false;
    if (!projectStore.isOpen) {
      await projectStore.enterSingleFileMode();
      uiStore.sidebarVisible = false;
    }
    tabsStore.openTab(filePath, result.data);
    await commands.registerOpenFile(filePath);
    if (line && line > 0) {
      requestAnimationFrame(() => {
        window.dispatchEvent(new CustomEvent('novelist-goto-line', { detail: { line } }));
      });
    }
    return true;
  }

  async function handleOpenFile() {
    // Mobile pickers return content:// / scoped URLs the backend cannot
    // read; files enter through `handleImportFileIntoProject` instead.
    if (platform.isMobile) return;
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Text files', extensions: ['md', 'markdown', 'txt', 'json', 'jsonl', 'csv', 'canvas', 'kanban', 'litstudy', 'novtrans'] }],
    });
    if (!selected) return;
    await openSingleFile(selected as string);
  }

  /** Mobile: copy a picked Markdown/text file into the open library project. */
  async function handleImportFileIntoProject() {
    const projectDir = projectStore.dirPath;
    if (!platform.isMobile || !projectDir) return;
    try {
      const staged = await pickAndStageFile('.md,.markdown,.txt,text/markdown,text/plain');
      if (!staged || projectStore.dirPath !== projectDir) return;
      await importStagedFile(staged.path, projectDir);
    } catch (error) {
      showOperationError(t('mobile.importFailed', { error: (error as Error)?.message ?? String(error) }));
    }
  }

  async function importStagedFile(stagedPath: string, projectDir: string): Promise<void> {
    const imported = await commands.importLibraryFile(stagedPath, projectDir);
    if (imported.status === 'error') {
      showOperationError(imported.error);
      return;
    }
    await projectStore.refreshFolder(projectDir);
    if (projectStore.dirPath === projectDir) await openSingleFile(imported.data);
  }

  /** Mobile "Open in Novelist" from the Files app and share sheets. */
  const openedDocuments = createOpenedDocuments({
    currentProject: () => projectStore.dirPath,
    openProject: (dir) => openProjectFromPath(dir),
    openFile: (path) => openSingleFile(path),
    importIntoProject: importStagedFile,
    importBook: (source) => {
      literaryImportMode = 'create';
      literaryImportSource = source;
      literaryImportDialogOpen = true;
    },
    notify: (message) => { operationError = message; },
  });

  /** Open the active file's containing folder as a project. */
  async function handleOpenContainingFolder() {
    const filePath = tabsStore.activeTab?.filePath;
    if (!filePath || isScratchFile(filePath)) return;
    const dir = pathDirname(filePath);
    if (dir) await openProjectFromPath(dir);
  }

  async function handleOpenRecent(path: string) {
    await openProjectFromPath(path);
  }

  const handleNewScratchFile = async () => {
    await projectOpenOwner.cancel();
    return createScratchFile();
  };
  const handleNewFile = () => createNewFileInProject();
  async function handleDeleteCurrentFile() {
    const tab = tabsStore.activeTab;
    if (!tab || isScratchFile(tab.filePath)) return;
    await deleteEntries([{
      path: tab.filePath,
      name: tab.fileName,
      is_dir: false,
    }], t);
  }
  const executeTemplateWrapper = (summary: TemplateFileSummary) => executeTemplate(summary, getActiveEditorView, t);
  function saveCurrentFileAsTemplate() {
    requestSaveCurrentAsTemplate(getActiveEditorView, t, (prefill) => {
      templateDialogRequest = { id: null, prefill };
    });
  }

  // Close-tab pipeline + guard against Cmd+W vs native onCloseRequested
  // double-firing. `closeTab.isClosing()` is read from useAppLifecycle below.
  const closeTab = createCloseTab();
  const handleCloseTab = closeTab.handleCloseTab;

  // --- Editor formatting helpers ---
  function getActiveEditorView(): EditorView | null {
    const tabId = tabsStore.activeTab?.id;
    if (!tabId) return null;
    return getEditorView(tabId) ?? null;
  }

  // --- Editor context menu (right-click inside .cm-content) ---
  const editorCtx = createEditorContextMenu(getActiveEditorView);
  let blockTypeSubmenuOpen = $state(false);
  let blockTypeTrigger = $state<HTMLButtonElement | null>(null);
  let blockTypeSubmenu = $state<HTMLDivElement | null>(null);
  let blockTypeSubmenuPosition = $state<{ left: number; top: number } | null>(null);
  const CONTEXT_SUBMENU_GAP = 4;
  const CONTEXT_VIEWPORT_MARGIN = 8;
  // Read-alias so markup expressions like `editorCtxMenu.x` stay byte-identical.
  // Writes (oncontextmenu handler below) go through `editorCtx.state = ...`.
  const editorCtxMenu = $derived(editorCtx.state);
  function closeBlockTypeSubmenu(restoreTriggerFocus = false) {
    blockTypeSubmenuOpen = false;
    blockTypeSubmenuPosition = null;
    if (restoreTriggerFocus) blockTypeTrigger?.focus();
  }
  function closeEditorCtxMenu() {
    closeBlockTypeSubmenu();
    editorCtx.close();
  }
  function positionBlockTypeSubmenu() {
    if (!blockTypeTrigger || !blockTypeSubmenu) return;
    const triggerRect = blockTypeTrigger.getBoundingClientRect();
    const submenuRect = blockTypeSubmenu.getBoundingClientRect();
    const scale = rootScale();
    const visualViewport = window.visualViewport;
    const viewportLeft = (visualViewport?.offsetLeft ?? 0) / scale;
    const viewportTop = (visualViewport?.offsetTop ?? 0) / scale;
    const viewportRight = viewportLeft + (visualViewport?.width ?? window.innerWidth) / scale;
    const viewportBottom = viewportTop + (visualViewport?.height ?? window.innerHeight) / scale;
    const triggerLeft = triggerRect.left / scale;
    const triggerRight = triggerRect.right / scale;
    const triggerTop = triggerRect.top / scale;
    const submenuWidth = submenuRect.width / scale;
    const submenuHeight = submenuRect.height / scale;

    let left = triggerRight + CONTEXT_SUBMENU_GAP;
    if (left + submenuWidth > viewportRight - CONTEXT_VIEWPORT_MARGIN) {
      left = triggerLeft - submenuWidth - CONTEXT_SUBMENU_GAP;
    }
    left = Math.min(
      Math.max(viewportLeft + CONTEXT_VIEWPORT_MARGIN, left),
      Math.max(
        viewportLeft + CONTEXT_VIEWPORT_MARGIN,
        viewportRight - CONTEXT_VIEWPORT_MARGIN - submenuWidth,
      ),
    );
    const top = Math.min(
      Math.max(viewportTop + CONTEXT_VIEWPORT_MARGIN, triggerTop),
      Math.max(
        viewportTop + CONTEXT_VIEWPORT_MARGIN,
        viewportBottom - CONTEXT_VIEWPORT_MARGIN - submenuHeight,
      ),
    );
    blockTypeSubmenuPosition = { left, top };
  }
  async function openBlockTypeSubmenu(focusFirst = false) {
    blockTypeSubmenuOpen = true;
    await tick();
    if (!blockTypeSubmenuOpen) return;
    positionBlockTypeSubmenu();
    if (focusFirst) {
      await tick();
      blockTypeSubmenu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    }
  }
  function handleBlockTypeTriggerKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowRight' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
      void openBlockTypeSubmenu(true);
    }
  }
  function handleBlockTypeSubmenuKeydown(event: KeyboardEvent) {
    const items = [...(blockTypeSubmenu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
    else if (event.key === 'ArrowUp') nextIndex = activeIndex <= 0 ? items.length - 1 : activeIndex - 1;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = items.length - 1;
    else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      event.stopPropagation();
      closeBlockTypeSubmenu(true);
      return;
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeEditorCtxMenu();
      getActiveEditorView()?.focus();
      return;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (items.length > 0 && nextIndex !== null) items[nextIndex]?.focus();
  }
  const editorCtxCut = () => editorCtx.cut();
  const editorCtxCopy = () => editorCtx.copy();
  const editorCtxPaste = () => editorCtx.paste();
  const editorCtxSelectAll = () => editorCtx.selectAll();
  const editorCtxRunCommand = (id: string) => editorCtx.runCommand(id);

  function wrapSelection(before: string, after: string) {
    const view = getActiveEditorView();
    if (view) fmt.wrapSelection(view, before, after);
  }
  function toggleWrap(marker: string) {
    const view = getActiveEditorView();
    if (view) fmt.toggleWrap(view, marker);
  }
  function toggleLinePrefix(prefix: string) {
    const view = getActiveEditorView();
    if (view) fmt.toggleLinePrefix(view, prefix);
  }

  function saveActiveFile() {
    void activeEditorRef?.saveCurrentFile();
  }

  const handleKeydown = createKeydownHandler({
    openNewWindow: () => openNewWindow(),
    saveActiveFile,
    toggleProjectSearch: () => { projectSearchOpen = !projectSearchOpen; },
    getRecentProjects: () => recentProjects,
    openProjectFromPath: (path) => { void openProjectFromPath(path); },
  });

  function handleMoveSection(sourceFrom: number, targetFrom: number) {
    const tabId = tabsStore.activeTab?.id;
    if (!tabId) return;
    const view = getEditorView(tabId);
    if (!view) return;
    moveSection(view, headings, sourceFrom, targetFrom);
  }

  function handleGoToLine() {
    const ref = activeEditorRef;
    promptGoToLine(t('gotoline.prompt'), (line) => ref?.jumpToAbsoluteLine(line));
  }

  onMount(() => {
    startupMark('frontend.app.onMount.begin');
    // Wire up i18n for shortcuts store (needs Svelte compile context)
    initShortcutsI18n(t);
    // Reveal overlay scrollbars while actively scrolling (hover reveal is CSS).
    const unlistenScrollAutoHide = initScrollAutoHide();
    const handleOperationError = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: unknown }>).detail;
      if (typeof detail?.message === 'string' && detail.message.trim()) {
        showOperationError(detail.message);
      }
    };
    window.addEventListener('novelist-operation-error', handleOperationError);
    window.addEventListener('novelist-review-external-conflicts', reviewExternalConflicts);
    // Kick off global settings load so reactive consumers see real values
    // as soon as IPC answers. Safe if no project is open — falls back to
    // ~/.novelist/settings.json defaults.
    void settingsStore.load(null);

    // Expose test API when running in browser-mode E2E tests
    if ((window as any).__TAURI_MOCK_STATE__) {
      (window as any).__test_api__ = {
        toggleSidebar: () => uiStore.toggleSidebar(),
        toggleZen: () => uiStore.toggleZen(),
        toggleSplit: () => tabsStore.toggleSplit(),
        toggleSettings: () => uiStore.toggleSettings(),
        save: () => activeEditorRef?.saveCurrentFile(),
        newFile: () => { projectStore.dirPath ? handleNewFile() : handleNewScratchFile(); },
        openProject: (path: string) => openProjectFromPath(path),
        openFile: (path: string) => openSingleFile(path),
        getActiveEditor: () => {
          const tab = tabsStore.activeTab;
          const view = getActiveEditorView();
          if (!tab || !view || !view.dom.isConnected) return null;
          return { tabId: tab.id, filePath: tab.filePath, view };
        },
        setActiveEditorDocument: async (
          content: string,
          selection: { anchor: number; head: number },
        ) => {
          const { Transaction } = await import('@codemirror/state');
          const view = getActiveEditorView();
          if (!view || !view.dom.isConnected) throw new Error('Active editor is not ready');
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: content },
            selection,
            annotations: Transaction.addToHistory.of(false),
          });
          view.focus();
        },
      };
    }

    // Commands must be registered before first-paint so global shortcuts
    // (Cmd+P, Cmd+K, Cmd+Shift+P, …) respond from the very first frame.
    registerAppCommands({
      t,
      getActiveEditorView,
      renameCurrentFile: () => activeEditorRef?.renameCurrentFile(),
      deleteCurrentFile: () => { void handleDeleteCurrentFile(); },
      openNewWindow,
      handleNewFile,
      handleNewScratchFile,
      handleOpenFile,
      handleOpenDirectory,
      handleOpenContainingFolder,
      handleCloseTab,
      handleImportFileIntoProject,
      handleGoToLine,
      saveCurrentFileAsTemplate,
      togglePalette: () => { paletteOpen = !paletteOpen; },
      openMovePalette: () => { movePaletteSource = null; movePaletteOpen = true; },
      toggleProjectSearch: () => { projectSearchOpen = !projectSearchOpen; },
      openExportDialog: () => { exportDialogOpen = true; },
      openNewProjectDialog: () => { newProjectDialogOpen = true; },
      toggleMindmapOverlay: () => { mindmapOverlayOpen = !mindmapOverlayOpen; },
      requestProjectSwitcher: () => { uiStore.revealSidebar(); projectSwitcherTrigger++; },
    });

    // Lifecycle wiring (onCloseRequested, WebDAV auto-sync) stays pre-paint so
    // quitting during the first frame still prompts on unsaved changes.
    const unlistenLifecycle = useAppLifecycle({
      t,
      isClosingTab: () => closeTab.isClosing(),
      saveDirtyTabs: () => autoSave.runOnce(),
    });

    // Sidebar "Move to…" (touch alternative to drag-and-drop).
    const handleOpenMovePalette = (event: Event) => {
      const detail = (event as CustomEvent<OpenMovePaletteDetail>).detail;
      if (!detail?.sourcePath) return;
      movePaletteSource = detail.sourcePath;
      movePaletteOpen = true;
    };
    window.addEventListener(OPEN_MOVE_PALETTE_EVENT, handleOpenMovePalette);
    // Focus events fire synchronously while Svelte tears down a focused
    // element (inside a block effect), where writing $state is illegal, so
    // the flag is updated in a microtask and only when it changes.
    const setEditorFocused = (focused: boolean) => {
      queueMicrotask(() => {
        if (editorFocused !== focused) editorFocused = focused;
      });
    };
    const handleFocusIn = (event: FocusEvent) => {
      setEditorFocused(!!(event.target as Element | null)?.closest?.('.cm-editor'));
    };
    const handleFocusOut = (event: FocusEvent) => {
      setEditorFocused(!!(event.relatedTarget as Element | null)?.closest?.('.cm-editor'));
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);

    // Deferred teardown handles — nulled until the rAF fires. The cleanup
    // closure optional-chains so unmounting before first-paint is safe.
    let unlistenAppEvents: (() => void) | null = null;
    let unlistenMenu: (() => void) | null = null;
    let stopAccountSync: (() => void) | null = null;
    let appMounted = true;

    startupMark('frontend.app.onMount.end');
    // Wait one frame so "first-paint" reflects the actual paint after mount.
    // After painting, wire the non-critical event bridges + kick off
    // deferred startup work (plugin scan, recent-projects refresh, updater).
    const scheduleFirstFrame = (callback: FrameRequestCallback) => {
      if ((window as typeof window & { __PW_ACTIVE__?: boolean }).__PW_ACTIVE__) {
        window.setTimeout(() => callback(performance.now()), 0);
      } else {
        requestAnimationFrame(callback);
      }
    };
    scheduleFirstFrame(() => {
      startupMark('frontend.app.first-paint');
      runStartupTask('startupReport', () => startupReport());

      // Account sync is optional and starts after paint, independently of
      // local settings, writing, project loading, and the startup task queue.
      void import('$lib/services/account-sync').then(({ accountSync }) => {
        if (appMounted) stopAccountSync = accountSync.start();
      }).catch(() => {
        // The account panel reports account errors without blocking the app.
      });

      // Load recent projects for Cmd+Number switching.
      runStartupTask('refreshRecentProjects', () => refreshRecentProjects());

      // Load UI extensions from installed plugins. Deferred to idle so the
      // plugin disk scan (ensure_bundled_plugins + manifest parsing) runs
      // outside of the first-paint window. Built-in AI panels are hardcoded
      // into extensionStore so the toggle-tabs render without the scan.
      const scheduleIdle: (cb: () => void) => void =
        typeof (globalThis as any).requestIdleCallback === 'function'
          ? (cb) => (globalThis as any).requestIdleCallback(cb, { timeout: 2000 })
          : (cb) => setTimeout(cb, 200);
      scheduleIdle(() => {
        runStartupTask('extensionStore.loadFromPlugins', () => extensionStore.loadFromPlugins());
      });

      // Async event listeners — consolidated in $lib/composables/app-events.
      unlistenAppEvents = wireAppEvents({
        onConflict: (path) => {
          tabsStore.markExternalConflict(path);
          if (!conflictQueue.includes(path)) conflictQueue = [...conflictQueue, path];
        },
        onRecentProjectsUpdated: (list) => { recentProjects = list; },
        onGotoLine: (line) => {
          const ref = activeEditorRef;
          ref?.jumpToAbsoluteLine(line);
        },
        onOpenProjectInThisWindow: (dirPath) => openProjectFromPath(dirPath),
        onDocumentsOpened: () => openedDocuments.receive(),
      });

      // Spawned-window seed: this window may have been launched by the
      // cli-open routing helper with `#project=…` or `#file=…` in its hash.
      runStartupTask('consumeWindowSeed', () => consumeWindowSeed({
        openProject: (path) => openProjectFromPath(path),
        openFile: (filePath, line) => openSingleFile(filePath, line),
      }));

      // Native menu → commandRegistry dispatch bridge.
      if (platform.can('native_menu')) {
        unlistenMenu = wireMenuEvents({
          onOpenRecent: (path) => { void handleOpenRecent(path); },
        });
      }

      // Check for updates silently after startup (5s delay to not block UI).
      // iOS updates via TestFlight, Android APKs are reinstalled manually.
      if (platform.can('self_update')) {
        setTimeout(async () => {
          runStartupTask('checkForUpdates', async () => {
            const { checkForUpdates } = await import('$lib/updater');
            await checkForUpdates(true);
          });
        }, 5000);
      }
    });

    return () => {
      appMounted = false;
      stopAccountSync?.();
      unlistenAppEvents?.();
      unlistenLifecycle();
      unlistenMenu?.();
      unlistenScrollAutoHide();
      window.removeEventListener('novelist-operation-error', handleOperationError);
      window.removeEventListener('novelist-review-external-conflicts', reviewExternalConflicts);
      window.removeEventListener(OPEN_MOVE_PALETTE_EVENT, handleOpenMovePalette);
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (editorCtxMenu && e.key === 'Escape') { closeEditorCtxMenu(); e.preventDefault(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && dismissTopBackLayer()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    handleKeydown(e);
  }}
  ondragend={clearSidebarDragState}
  ondrop={clearSidebarDragState}
  onmousedown={(e) => {
    // Mobile has no draggable native title bar; a tap near the top must
    // never be swallowed by startDragging().
    if (!platform.isMobile) handleTitlebarDrag(e);
  }}
  onclick={closeEditorCtxMenu}
  oncontextmenu={(e: MouseEvent) => {
    // Mobile: long-press/selection callouts (copy, paste, look up, dictation)
    // stay native; formatting lives in the touch format bar instead. A
    // trackpad's secondary click gets the same menu as on the desktop.
    if (platform.isMobile && !platform.mousePointer) return;
    const target = e.target as HTMLElement | null;
    if (!target) { e.preventDefault(); return; }
    // Inside the editor: show a styled custom menu (matches the app theme)
    // instead of the native WKWebView one.
    if (target.closest('.cm-content')) {
      e.preventDefault();
      closeBlockTypeSubmenu();
      const view = getActiveEditorView();
      if (!view) { editorCtx.state = null; return; }
      const { from, to } = view.state.selection.main;
      const zoom = rootScale();
      editorCtx.state = {
        x: e.clientX / zoom,
        y: e.clientY / zoom,
        hasSelection: from !== to,
        from,
        to,
      };
      return;
    }
    // Other editable surfaces (inputs, textareas, contenteditable widgets)
    // keep their native context menu for OS text-editing affordances.
    const editable = target.closest('input, textarea, [contenteditable="true"]') !== null;
    if (!editable) e.preventDefault();
  }}
/>

{#if operationError}
  <div class="operation-error-toast" role="alert" data-testid="operation-error">
    <span>{operationError}</span>
    <button
      type="button"
      class="operation-error-dismiss"
      title={t('common.dismiss')}
      aria-label={t('common.dismiss')}
      onclick={() => { operationError = null; }}
    >
      <X size={15} />
    </button>
  </div>
{/if}

{#if editorCtxMenu}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    role="menu"
    tabindex="-1"
    class="context-menu"
    data-testid="editor-context-menu"
    use:clampToViewport={{ enabled: platform.isMobile, x: editorCtxMenu.x, y: editorCtxMenu.y }}
    style="left: {editorCtxMenu.x}px; top: {editorCtxMenu.y}px;"
    onclick={(e) => e.stopPropagation()}
    oncontextmenu={(e) => e.preventDefault()}
  >
    <button
      bind:this={blockTypeTrigger}
      type="button"
      role="menuitem"
      class="context-menu-item context-menu-submenu-trigger"
      data-testid="editor-ctx-block-type"
      aria-haspopup="menu"
      aria-expanded={blockTypeSubmenuOpen}
      aria-controls="editor-block-type-submenu"
      onclick={() => { void openBlockTypeSubmenu(); }}
      onmouseenter={() => { void openBlockTypeSubmenu(); }}
      onkeydown={handleBlockTypeTriggerKeydown}
    >
      <span>{t('editor.menu.blockType')}</span>
      <ChevronRight class="context-menu-submenu-chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
    </button>
    <div class="context-menu-separator"></div>
    {#if editorCtxMenu.hasSelection}
      <button role="menuitem" class="context-menu-item" data-testid="editor-ctx-ask-ai-talk" onclick={() => { editorCtxRunCommand('ai-talk-ask-selection'); closeEditorCtxMenu(); }}>{t('editor.menu.askAiTalk')}</button>
      <div class="context-menu-separator"></div>
      <button role="menuitem" class="context-menu-item" data-testid="editor-ctx-cut" onclick={() => { editorCtxCut(); closeEditorCtxMenu(); }}>{t('editor.menu.cut')}</button>
      <button role="menuitem" class="context-menu-item" data-testid="editor-ctx-copy" onclick={() => { editorCtxCopy(); closeEditorCtxMenu(); }}>{t('editor.menu.copy')}</button>
      <div class="context-menu-separator"></div>
      <button role="menuitem" class="context-menu-item" onclick={() => { editorCtxRunCommand('copy-rich-text'); closeEditorCtxMenu(); }}>{t('command.copyRichText')}</button>
      <button role="menuitem" class="context-menu-item" onclick={() => { editorCtxRunCommand('copy-plain-text'); closeEditorCtxMenu(); }}>{t('command.copyPlainText')}</button>
      <div class="context-menu-separator"></div>
    {/if}
    <button role="menuitem" class="context-menu-item" data-testid="editor-ctx-paste" onclick={() => { editorCtxPaste(); closeEditorCtxMenu(); }}>{t('editor.menu.paste')}</button>
    <div class="context-menu-separator"></div>
    <button role="menuitem" class="context-menu-item" data-testid="editor-ctx-select-all" onclick={() => { editorCtxSelectAll(); closeEditorCtxMenu(); }}>{t('editor.menu.selectAll')}</button>
    {#if blockTypeSubmenuOpen}
      <div
        bind:this={blockTypeSubmenu}
        id="editor-block-type-submenu"
        role="menu"
        tabindex="-1"
        class="context-menu context-submenu"
        data-positioned={blockTypeSubmenuPosition !== null}
        data-testid="editor-ctx-block-submenu"
        aria-label={t('editor.menu.blockType')}
        style:left={blockTypeSubmenuPosition ? `${blockTypeSubmenuPosition.left}px` : '0'}
        style:top={blockTypeSubmenuPosition ? `${blockTypeSubmenuPosition.top}px` : '0'}
        onkeydown={handleBlockTypeSubmenuKeydown}
      >
        {#each BLOCK_TRANSFORM_COMMANDS as command}
          <button
            type="button"
            role="menuitem"
            class="context-menu-item context-submenu-item"
            data-testid="editor-ctx-block-{command.target}"
            onclick={() => { editorCtxRunCommand(command.id); closeEditorCtxMenu(); }}
          >{t(command.labelKey)}</button>
        {/each}
      </div>
    {/if}
  </div>
{/if}

{#snippet sidebarContent()}
  <Sidebar
    onOpenProjectFromPath={openProjectFromPath}
    {recentProjects}
    onRemoveRecentProject={(path) => { recentProjects = recentProjects.filter(p => p.path !== path); }}
    onRefreshRecentProjects={refreshRecentProjects}
    openSwitcherTrigger={projectSwitcherTrigger}
  />
{/snippet}

{#snippet outlinePanel(closeOnNavigate: boolean)}
  {#await loadOutline() then { default: Outline }}
    <Outline
      {headings}
      onNavigate={(from) => { activeEditorRef?.scrollToPosition(from); if (closeOnNavigate) closePanelSheet(); }}
      onMoveSection={handleMoveSection}
    />
  {/await}
{/snippet}

<!-- Right-panel priority chain (draft › snapshot › stats › template ›
     literary › extension), shared by the docked column and the touch sheet. -->
{#snippet panelChain(width: string, closeOnNavigate: boolean)}
  {#if uiStore.draftVisible && tabsStore.activeTab}
    <div style="width: {width};">
      {#await loadDraftNote() then { default: DraftNote }}
        <DraftNote filePath={tabsStore.activeTab.filePath} />
      {/await}
    </div>
  {:else if uiStore.snapshotVisible}
    <div style="width: {width};">
      {#await loadSnapshotPanel() then { default: SnapshotPanel }}
        <SnapshotPanel />
      {/await}
    </div>
  {:else if uiStore.statsVisible && (projectStore.dirPath ?? tabsStore.activeTab)}
    <div style="width: {width};">
      {#await loadStatsPanel() then { default: StatsPanel }}
        <StatsPanel projectDir={projectStore.dirPath ?? tabsStore.activeTab?.filePath ?? ''} />
      {/await}
    </div>
  {:else if uiStore.templateVisible}
    <div style="width: {width};">
      {#await loadTemplatePanel() then { default: TemplatePanel }}
        <TemplatePanel
          onExecute={executeTemplateWrapper}
          openDialogRequest={templateDialogRequest}
          onDialogHandled={() => { templateDialogRequest = null; }}
        />
      {/await}
    </div>
  {:else if uiStore.literaryVisible && literaryProjectOpen}
    <div style="width: {width};">
      {#await loadLiteraryStudyPanel() then { default: LiteraryStudyPanel }}
        <LiteraryStudyPanel
          onOpenChapter={(relativePath) => { void openLiteraryChapter(relativePath); }}
          onReplaceBook={() => {
            literaryImportMode = 'replace';
            literaryImportDialogOpen = true;
          }}
        />
      {/await}
    </div>
  {:else if extensionStore.activePanelId}
    {@const activePanel = extensionStore.panels.find(p => p.pluginId === extensionStore.activePanelId)}
    {#if activePanel?.pluginId === 'ai-talk'}
      <div style="width: {width};">
        {#await loadAiTalkPanel() then { default: AiTalkPanel }}
          <ErrorBoundary><AiTalkPanel /></ErrorBoundary>
        {/await}
      </div>
    {:else if activePanel && tabsStore.activeTab}
      <div style="width: {width};">
        {#await loadPluginPanel() then { default: PluginPanel }}
          <PluginPanel
            extension={activePanel}
            onNavigate={(from) => { activeEditorRef?.scrollToPosition(from); if (closeOnNavigate) closePanelSheet(); }}
          />
        {/await}
      </div>
    {/if}
  {/if}
{/snippet}

{#if !projectStore.isOpen}
  <Welcome
    onOpenFile={handleOpenFile}
    onOpenDirectory={handleOpenDirectory}
    onOpenRecent={handleOpenRecent}
    onNewFile={handleNewScratchFile}
    onNewProject={() => { newProjectDialogOpen = true; }}
    onOpenSettingsSection={(section) => uiStore.openSettings(section)}
  />
{:else if uiStore.zenMode}
  {#await loadZenMode() then { default: ZenMode }}
    <ZenMode wordCount={zenWordCount}>
      <div class="flex-1 min-h-0 overflow-hidden w-full">
        {#if tabsStore.getPaneActiveTab('pane-1')}
          {#await loadEditor() then { default: Editor }}
            <ErrorBoundary><Editor paneId="pane-1" bind:wordCount={zenWordCount} bind:this={zenEditorRef} /></ErrorBoundary>
          {/await}
        {:else}
          <div class="flex items-center justify-center h-full" style="color: var(--novelist-text-secondary);">
            <div class="text-center">
              <p class="text-lg mb-2">{t('app.name')}</p>
              <p class="text-sm">{t('app.openFolder')}</p>
            </div>
          </div>
        {/if}
      </div>
    </ZenMode>
  {/await}
{:else}
  <!--
    Layout: sidebar | [editor-area] | outline
    Editor area: [pane1] | [pane2 if split] stacked vertically with shared status bar
    Touch shell (mobile / phone-narrow windows): top toolbar, sidebar drawer,
    right panels as a sheet, horizontal panel bar + format bar at the bottom.
  -->
  <div
    data-testid="app-layout"
    class="novelist-view-fade-in app-shell"
    class:app-shell-touch={platform.touchShell}
    data-layout={platform.layout}
    style="{isDraggingAny ? 'cursor: col-resize; user-select: none;' : ''}"
  >
  {#if platform.touchShell}
    {#await loadMobileToolbar() then { default: MobileToolbar }}
      <MobileToolbar />
    {/await}
  {/if}
  {#if conflictDeferred && conflictQueue.length}
    <div class="external-conflict-notice" role="status" data-testid="external-conflict-notice">
      <span>{t('conflict.deferred')}</span>
      <button type="button" data-testid="external-conflict-review" onclick={() => { conflictDeferred = false; }}>
        {t('conflict.review')}
      </button>
    </div>
  {/if}
  <div class="app-body flex w-full">
    {#if uiStore.sidebarIsDrawer}
      <!-- Drawer rendered below as an overlay. -->
    {:else if uiStore.sidebarVisible}
      <div data-testid="sidebar-region" class="shrink-0" style="width: {uiStore.sidebarWidth}px;">
        {@render sidebarContent()}
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="sidebar-edge">
        <button
          type="button"
          class="sidebar-toggle-handle"
          data-testid="sidebar-edge-toggle"
          title="{t('command.toggleSidebar')} ({formatShortcut(shortcutsStore.get('toggle-sidebar'))})"
          aria-label={t('command.toggleSidebar')}
          onclick={() => uiStore.toggleSidebar()}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10 4L6 8l4 4" />
          </svg>
        </button>
        <div class="panel-resize-handle" data-testid="sidebar-resize-handle" onpointerdown={startLeftSidebarDrag}></div>
      </div>
    {:else if projectStore.isOpen}
      <button
        type="button"
        class="sidebar-reopen-handle"
        data-testid="sidebar-edge-toggle"
        title="{t('command.toggleSidebar')} ({formatShortcut(shortcutsStore.get('toggle-sidebar'))})"
        aria-label={t('command.toggleSidebar')}
        onclick={() => uiStore.toggleSidebar()}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M6 4l4 4-4 4" />
        </svg>
      </button>
    {/if}

    <!-- Main editor column (contains split panes + status bar) -->
    <div data-testid="editor-region" class="flex flex-col flex-1 min-w-0 relative">
      <!-- Panes row: N resizable editor columns, dividers between them.
           Compact layouts render only the active pane (split is desktop-only). -->
      <div class="flex flex-1 min-h-0" bind:this={splitContainerRef} style="{isDraggingSplit ? 'cursor: col-resize; user-select: none;' : ''}">
        {#each tabsStore.panes as pane, i (pane.id)}
          {#if !platform.singlePane || pane.id === tabsStore.activePaneId}
          {#if i > 0 && !platform.singlePane}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <div class="split-divider" onpointerdown={startDividerDrag(i)}></div>
          {/if}
          <div class="flex flex-col min-w-0" style="flex: {platform.singlePane ? 1 : paneFlex(i)} 1 0%;">
            <EditorPane
              paneId={pane.id}
              index={i}
              isPrimary={i === 0}
              isActive={tabsStore.activePaneId === pane.id}
              onmetrics={handlePaneMetrics}
            />
          </div>
          {/if}
        {/each}
      </div>

      <!-- Shared status bar spanning all panes -->
      <div class="status-bar-slot">
        <StatusBar {wordCount} {cursorLine} {cursorCol} />
      </div>
    </div>

    <!-- Right panels (Outline + one of Draft/Snapshot/Stats) + toggle tabs -->
    {#if !rightPanelAsSheet}
    <div class="shrink-0 flex">
      <!-- Resize handle for right panel -->
      {#if rightPanelContentVisible}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="panel-resize-handle" data-testid="right-panel-resize-handle" onpointerdown={startRightPanelDrag}></div>
      {/if}
      <!-- Panel content -->
      {#if outlineDocked}
        <div class="overflow-y-auto" data-testid="outline-docked" style="width: {rightPanels.outlineWidth}px; border-right: 1px solid var(--novelist-border-subtle, var(--novelist-border));">
          {@render outlinePanel(false)}
        </div>
      {/if}
      {@render panelChain(`${rightPanels.panelWidth}px`, false)}
      {#if !platform.touchShell}
      <!-- Vertical toggle tabs -->
      <div
        class="flex flex-col rail-strip"
        style="background: var(--novelist-editor-chrome-bg, var(--novelist-desk-bg, var(--novelist-bg))); {rightPanelContentVisible ? 'border-left: 1px solid var(--novelist-border-subtle, var(--novelist-border));' : ''}"
      >
        <button
          type="button"
          class="rail-tab"
          class:rail-tab-active={uiStore.outlineVisible}
          aria-pressed={uiStore.outlineVisible}
          onclick={() => uiStore.toggleOutline()}
          title="{t('command.toggleOutline')} ({formatShortcut(shortcutsStore.get('toggle-outline'))})"
        >
          {t('outline.title')}
        </button>
        <button
          type="button"
          class="rail-tab"
          class:rail-tab-active={uiStore.draftVisible}
          aria-pressed={uiStore.draftVisible}
          onclick={() => { extensionStore.closePanel(); uiStore.toggleDraft(); }}
          title="{t('command.toggleDraft')} ({formatShortcut(shortcutsStore.get('toggle-draft'))})"
        >
          {t('draft.title')}
        </button>
        <button
          type="button"
          class="rail-tab"
          class:rail-tab-active={uiStore.snapshotVisible}
          aria-pressed={uiStore.snapshotVisible}
          onclick={() => { extensionStore.closePanel(); uiStore.toggleSnapshot(); }}
          title="{t('command.toggleSnapshot')} ({formatShortcut(shortcutsStore.get('toggle-snapshot'))})"
        >
          {t('snapshot.title')}
        </button>
        <button
          type="button"
          class="rail-tab"
          class:rail-tab-active={uiStore.statsVisible}
          aria-pressed={uiStore.statsVisible}
          onclick={() => { extensionStore.closePanel(); uiStore.toggleStats(); }}
          title="{t('command.toggleStats')} ({formatShortcut(shortcutsStore.get('toggle-stats'))})"
        >
          {t('stats.title')}
        </button>
        <button
          type="button"
          class="rail-tab"
          class:rail-tab-active={uiStore.templateVisible}
          aria-pressed={uiStore.templateVisible}
          data-testid="toggle-template"
          onclick={() => { extensionStore.closePanel(); uiStore.toggleTemplate(); }}
          title="{t('command.toggleTemplate')} ({formatShortcut(shortcutsStore.get('toggle-template'))})"
        >
          {t('template.title')}
        </button>
        {#if literaryProjectOpen}
          <button
            type="button"
            class="rail-tab"
            class:rail-tab-active={uiStore.literaryVisible}
            aria-pressed={uiStore.literaryVisible}
            data-testid="toggle-literary-study"
            onclick={() => {
              extensionStore.activePanelId = null;
              uiStore.toggleLiterary();
            }}
            title={t('literaryPanel.title')}
          >
            {t('literaryPanel.shortTitle')}
          </button>
        {/if}
        {#each extensionStore.panels.filter(p => p.pluginId !== 'mindmap') as panel}
          {@const isPanelActive = !uiStore.activeRightPanel && extensionStore.activePanelId === panel.pluginId}
          <button
            type="button"
            class="rail-tab"
            class:rail-tab-active={isPanelActive}
            aria-pressed={isPanelActive}
            data-testid="panel-toggle-{panel.pluginId}"
            onclick={() => {
              if (uiStore.activeRightPanel !== null && extensionStore.activePanelId === panel.pluginId) {
                uiStore.activeRightPanel = null;
              } else {
                uiStore.activeRightPanel = null;
                extensionStore.togglePanel(panel.pluginId);
              }
            }}
            title={t('command.togglePanel', { name: panel.label })}
          >
            {panel.label}
          </button>
        {/each}
      </div>
      {/if}
    </div>
    {/if}

    {#if uiStore.sidebarIsDrawer}
      {#if uiStore.sidebarDrawerOpen}
        <button
          type="button"
          class="touch-scrim"
          data-testid="sidebar-drawer-scrim"
          aria-label={t('mobile.closeFiles')}
          onclick={() => uiStore.closeSidebarDrawer()}
        ></button>
      {/if}
      <div
        bind:this={sidebarDrawerEl}
        class="sidebar-drawer"
        class:sidebar-drawer-open={uiStore.sidebarDrawerOpen}
        data-testid="sidebar-region"
        role="dialog"
        tabindex="-1"
        aria-modal="true"
        aria-label={t('mobile.files')}
        inert={!uiStore.sidebarDrawerOpen}
        onkeydown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); uiStore.closeSidebarDrawer(); } }}
      >
        {@render sidebarContent()}
      </div>
    {/if}

    {#if sheetPanel}
      <section
        class="panel-sheet"
        class:panel-sheet-full={platform.layout === 'phone'}
        data-testid="panel-sheet"
        aria-label={sheetTitle}
      >
        <header class="panel-sheet-header">
          <h2 class="panel-sheet-title">{sheetTitle}</h2>
          <button
            type="button"
            class="panel-sheet-close"
            data-testid="panel-sheet-close"
            aria-label={t('mobile.closePanel', { name: sheetTitle })}
            title={t('mobile.closePanel', { name: sheetTitle })}
            onclick={closePanelSheet}
          >
            <X size={20} />
          </button>
        </header>
        <div class="panel-sheet-body">
          {#if sheetPanel === 'outline'}
            <div class="panel-sheet-scroll">{@render outlinePanel(platform.layout === 'phone')}</div>
          {:else}
            {@render panelChain('100%', platform.layout === 'phone')}
          {/if}
        </div>
      </section>
    {/if}
  </div>
  {#if showPanelBar}
    {#await loadMobilePanelBar() then { default: MobilePanelBar }}
      <MobilePanelBar entries={touchPanelEntries} />
    {/await}
  {/if}
  {#if showFormatBar}
    {#await loadFormatToolbar() then { default: FormatToolbar }}
      <FormatToolbar getView={getActiveEditorView} {editorFocused} />
    {/await}
  {/if}
  </div>
{/if}

{#if conflictFilePath}
  {#await loadConflictDialog() then { default: ConflictDialog }}
    {#key conflictFilePath}
    <ConflictDialog
      filePath={conflictFilePath}
      onKeepMine={(path) => resolveConflict(path, handleKeepMine)}
      onLoadTheirs={(path) => resolveConflict(path, handleLoadTheirs)}
      onClose={(path) => { conflictQueue = conflictQueue.filter(p => p !== path); }}
      onCancel={() => { conflictDeferred = true; }}
    />
    {/key}
  {/await}
{/if}

{#if paletteOpen}
  {#await loadCommandPalette() then { default: CommandPalette }}
    <CommandPalette onClose={() => { paletteOpen = false; }} />
  {/await}
{/if}

{#if movePaletteOpen}
  {#await loadMoveFilePalette() then { default: MoveFilePalette }}
    <MoveFilePalette sourcePath={movePaletteSource ?? undefined} onClose={() => {
      movePaletteOpen = false;
      movePaletteSource = null;
      // Return focus to the editor on the next frame so typing resumes without
      // a manual click. rAF waits for the palette's input to unmount first.
      // Mobile skips it: focusing would pop the on-screen keyboard.
      const tabId = tabsStore.activeTab?.id;
      if (tabId && !platform.isMobile) requestAnimationFrame(() => focusOpenedEditor(getEditorView(tabId)));
    }} />
  {/await}
{/if}

{#if exportDialogOpen}
  {#await loadExportDialog() then { default: ExportDialog }}
    <ExportDialog onClose={() => { exportDialogOpen = false; }} />
  {/await}
{/if}

{#if uiStore.settingsOpen}
  {#await loadSettings() then { default: Settings }}
    <Settings
      onClose={() => { uiStore.settingsOpen = false; }}
      onOpenProject={(path) => {
        uiStore.settingsOpen = false;
        void openProjectFromPath(path);
      }}
    />
  {/await}
{/if}

{#if projectSearchOpen}
  {#await loadProjectSearch() then { default: ProjectSearch }}
    <ProjectSearch onClose={() => { projectSearchOpen = false; }} />
  {/await}
{/if}

{#if mindmapOverlayOpen}
  {@const activeTab = tabsStore.activeTab}
  {@const view = activeTab ? getEditorView(activeTab.id) : undefined}
  {@const mdContent = view?.state.doc.toString() ?? activeTab?.content ?? ''}
  {#await loadMindmapOverlay() then { default: MindmapOverlay }}
    <MindmapOverlay content={mdContent} onClose={() => { mindmapOverlayOpen = false; }} />
  {/await}
{/if}

{#if newProjectDialogOpen}
  {#await loadNewProjectDialog() then { default: NewProjectDialog }}
    <NewProjectDialog
      onClose={() => { newProjectDialogOpen = false; }}
      onProjectCreated={(path) => openProjectFromPath(path)}
      onLiteraryImport={() => {
        newProjectDialogOpen = false;
        literaryImportMode = 'create';
        literaryImportDialogOpen = true;
      }}
      onBookTranslationImport={() => {
        newProjectDialogOpen = false;
        translationImportDialogOpen = true;
      }}
    />
  {/await}
{/if}

{#if literaryImportDialogOpen}
  {#await loadLiteraryImportDialog() then { default: LiteraryImportDialog }}
    {#key literaryImportSource}
    <LiteraryImportDialog
      onClose={() => { literaryImportDialogOpen = false; literaryImportSource = null; }}
      mode={literaryImportMode}
      initialSource={literaryImportSource}
      projectPath={projectStore.dirPath}
      beforeReplace={prepareLiteraryBookReplacement}
      onProjectCreated={handleLiteraryProjectCreated}
      onBookReplaced={handleLiteraryBookReplaced}
    />
    {/key}
  {/await}
{/if}

{#if translationImportDialogOpen}
  {#await loadTranslationImportDialog() then { default: TranslationImportDialog }}
    <TranslationImportDialog
      onClose={() => { translationImportDialogOpen = false; }}
      onProjectCreated={handleBookTranslationProjectCreated}
    />
  {/await}
{/if}

{#if updaterState.phase === 'available'}
  {#await loadUpdateAvailableBanner() then { default: UpdateAvailableBanner }}
    <UpdateAvailableBanner />
  {/await}
{/if}

{#if updaterState.phase === 'downloading' || updaterState.phase === 'installing' || updaterState.phase === 'ready' || updaterState.phase === 'error'}
  {#await loadUpdateProgressModal() then { default: UpdateProgressModal }}
    <UpdateProgressModal />
  {/await}
{/if}

<!-- Last so it stacks above any dialog that triggered it (close-tab inside
     an import dialog, "Restart Now" in the update modal). -->
{#if unsavedPromptState.pending}
  {#await loadUnsavedChangesDialog() then { default: UnsavedChangesDialog }}
    <UnsavedChangesDialog
      fileNames={unsavedPromptState.pending.fileNames}
      saveLabel={unsavedPromptState.pending.saveLabel}
      onSave={() => resolveUnsavedPrompt('save')}
      onDontSave={() => resolveUnsavedPrompt('discard')}
      onCancel={() => resolveUnsavedPrompt('cancel')}
    />
  {/await}
{/if}

<style>
  .external-conflict-notice {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--novelist-border);
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    font-size: 0.875rem;
  }
  .external-conflict-notice button {
    padding: 4px 10px;
    border: 1px solid var(--novelist-border);
    border-radius: var(--novelist-control-radius);
    background: var(--novelist-bg);
    color: var(--novelist-accent);
    cursor: pointer;
  }
  @media (pointer: coarse) {
    .external-conflict-notice button { min-height: var(--novelist-touch-target); min-width: var(--novelist-touch-target); }
  }
  .operation-error-toast {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 500;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    width: min(420px, calc(100vw - 32px));
    padding: 10px 10px 10px 12px;
    border: 1px solid color-mix(in srgb, #d24a4a 58%, var(--novelist-border));
    border-radius: 6px;
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    box-shadow: 0 6px 18px color-mix(in srgb, #000 16%, transparent);
    font-size: 13px;
    line-height: 1.4;
  }

  .operation-error-toast span {
    min-width: 0;
    flex: 1;
  }

  .operation-error-dismiss {
    display: inline-flex;
    flex: 0 0 26px;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
  }

  .operation-error-dismiss:hover {
    background: var(--novelist-hover);
    color: var(--novelist-text);
  }

  .split-divider {
    flex-shrink: 0;
    width: 5px;
    cursor: col-resize;
    touch-action: none;
    background: var(--novelist-border-subtle, var(--novelist-border));
    transition: background 150ms;
  }
  .split-divider:hover {
    background: var(--novelist-accent);
  }

  .panel-resize-handle {
    position: relative;
    flex-shrink: 0;
    width: 4px;
    cursor: col-resize;
    touch-action: none;
    background: var(--novelist-border-subtle, var(--novelist-border));
    transition: background 150ms;
  }
  .panel-resize-handle:hover {
    background: var(--novelist-accent);
  }

  /* Touch: the line stays 4px, its grab area reaches 12px into both
     neighbours, and a grip shows that it can be dragged. */
  @media (pointer: coarse) {
    .panel-resize-handle::before {
      content: '';
      position: absolute;
      inset: 0 -12px;
      z-index: 60;
    }
    .panel-resize-handle::after {
      content: '';
      position: absolute;
      top: 50%;
      left: 50%;
      z-index: 60;
      width: 5px;
      height: 36px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--novelist-text-secondary) 55%, transparent);
      transform: translate(-50%, -50%);
      pointer-events: none;
    }
  }
  /* The touch toolbar owns the sidebar toggle; the 12px hover tab would only
     swallow presses meant for the resize grip. */
  .app-shell-touch .sidebar-toggle-handle,
  .app-shell-touch .sidebar-reopen-handle {
    display: none;
  }

  .sidebar-edge {
    position: relative;
    flex-shrink: 0;
    box-sizing: border-box;
    width: 4px;
    display: flex;
    align-items: stretch;
    background: var(--novelist-sidebar-bg);
    border-left: 1px solid var(--novelist-border-subtle, var(--novelist-border));
  }
  .sidebar-edge .panel-resize-handle {
    width: 4px;
    margin-left: 0;
    background: transparent;
  }
  .sidebar-edge .panel-resize-handle:hover {
    background: color-mix(in srgb, var(--novelist-accent) 16%, var(--novelist-sidebar-bg));
  }
  .sidebar-toggle-handle,
  .sidebar-reopen-handle {
    position: absolute;
    top: 50%;
    z-index: 70;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 12px;
    height: 26px;
    padding: 0;
    border: 1px solid color-mix(in srgb, var(--novelist-accent) 22%, var(--novelist-border));
    background: var(--novelist-sidebar-bg);
    color: color-mix(in srgb, var(--novelist-accent) 45%, var(--novelist-text-tertiary, var(--novelist-text-secondary)));
    cursor: pointer;
    transform: translateY(-50%);
    transition: color 120ms, border-color 120ms, background 120ms, box-shadow 120ms, opacity 120ms;
  }
  .sidebar-toggle-handle svg,
  .sidebar-reopen-handle svg {
    width: 8px;
    height: 8px;
  }
  .sidebar-toggle-handle {
    right: -5px;
    border-radius: 0 5px 5px 0;
    /* Hidden at rest; revealed when the pointer is over the sidebar or its
       edge (or when focused via keyboard). Keeps the writing surface clean. */
    opacity: 0;
  }
  [data-testid='sidebar-region']:hover + .sidebar-edge .sidebar-toggle-handle,
  .sidebar-edge:hover .sidebar-toggle-handle,
  .sidebar-toggle-handle:focus-visible {
    opacity: 1;
  }
  .sidebar-reopen-handle {
    left: 0;
    border-left: none;
    border-radius: 0 5px 5px 0;
  }
  .sidebar-toggle-handle:hover,
  .sidebar-reopen-handle:hover {
    color: var(--novelist-accent);
    border-color: color-mix(in srgb, var(--novelist-accent) 70%, var(--novelist-border));
    background: var(--novelist-sidebar-hover);
    box-shadow: 0 1px 4px color-mix(in srgb, var(--novelist-text) 8%, transparent);
  }
  .sidebar-toggle-handle:focus-visible,
  .sidebar-reopen-handle:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--novelist-accent) 36%, transparent);
    outline-offset: 2px;
  }

  /* --- Desktop right rail -------------------------------------------------
     Vertical panel toggles at 11px; recessed at rest so the writing surface
     leads, full contrast on hover/focus/active. */
  .rail-strip {
    transition: opacity 150ms ease;
  }
  .rail-tab {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    padding: 6px 0;
    border: none;
    background: transparent;
    /* Plain text-secondary is ~3.5:1 on sepia; nudging toward text gives
       ~5:1 there and raises contrast on every theme the same way. */
    color: color-mix(in srgb, var(--novelist-text) 35%, var(--novelist-text-secondary));
    opacity: 0.38;
    writing-mode: vertical-rl;
    font-size: 11px;
    line-height: 1;
    letter-spacing: 0.04em;
    white-space: nowrap;
    user-select: none;
    cursor: pointer;
    transition: color 100ms, background 100ms, opacity 150ms ease;
  }
  .rail-strip:hover .rail-tab,
  .rail-strip:focus-within .rail-tab {
    opacity: 1;
  }
  .rail-tab:hover {
    background: var(--novelist-sidebar-hover, var(--novelist-hover));
    color: var(--novelist-text);
  }
  .rail-tab.rail-tab-active,
  .rail-tab.rail-tab-active:hover {
    opacity: 1;
    background: color-mix(in srgb, var(--novelist-accent) 12%, transparent);
    color: var(--novelist-accent);
  }
  :global([data-testid='status-bar']) {
    border-top: 1px solid var(--novelist-border-subtle);
  }
  :global(html[data-page-mode='page'] [data-testid='status-bar']) {
    border-top-color: transparent;
  }
  .rail-tab:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--novelist-accent) 55%, transparent);
    outline-offset: -2px;
    color: var(--novelist-text);
  }
  .rail-tab-active:focus-visible {
    color: var(--novelist-accent);
  }

  /* --- Status bar ----------------------------------------------------------
     StatusBar renders a fixed 20px row; on narrow phones its spans wrapped
     and spilled over the panel bar below. Keep it one line, let only the
     file name ellipsize, and never let the editor column squeeze it. */
  .status-bar-slot {
    flex-shrink: 0;
    min-width: 0;
  }
  .status-bar-slot :global([data-testid='status-bar']) {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
  }
  .status-bar-slot :global([data-testid='status-bar'] > span) {
    flex-shrink: 0;
  }
  .status-bar-slot :global([data-testid='status-bar'] > span.ml-auto) {
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
  }
  .status-bar-slot :global([data-testid='status-bar'] > span.ml-auto > span) {
    flex-shrink: 0;
  }
  /* Must out-rank the `> span.ml-auto > span` rule above. */
  .status-bar-slot :global([data-testid='status-bar'] > span.ml-auto > [data-testid='status-file-name']) {
    flex-shrink: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Touch: phone font is 12px (app.css), so give the row its own height
     instead of the desktop 20px box the text overflowed. */
  .app-shell-touch .status-bar-slot :global([data-testid='status-bar']) {
    height: auto;
    min-height: 24px;
    padding-top: 3px;
    padding-bottom: 3px;
    line-height: 18px;
  }
  /* Separate the status row from the pill bar so the chips never butt
     against it or the gesture area. */
  .app-shell-touch :global([data-testid='mobile-panel-bar']) {
    padding-top: 4px;
    padding-bottom: 4px;
  }

  /* Pane drop overlays — only rendered while a sidebar file drag is in flight. */

  /* --- Shell ------------------------------------------------------------ */
  .app-shell {
    display: flex;
    flex-direction: column;
    width: 100%;
    height: 100%;
  }
  .app-body {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  /* Notch / rounded-corner insets in landscape (iOS; Android's native
     root padding already shrinks the WebView, so env() is 0 there). */
  .app-shell-touch .app-body {
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
  }
  /* Home indicator: the shell pads once (bottom bars, status bar, sheets and
     the drawer all sit above it); with the keyboard up the inset is moot. */
  :global(html[data-keyboard='closed']) .app-shell-touch {
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }

  :global(html[data-mobile='true']) .operation-error-toast {
    top: calc(var(--novelist-safe-top, 0px) + 52px);
    right: max(12px, env(safe-area-inset-right, 0px));
    bottom: auto;
    width: min(420px, calc(100vw - 24px));
  }
  @media (pointer: coarse) {
    .operation-error-dismiss {
      flex-basis: var(--novelist-touch-target);
      width: var(--novelist-touch-target);
      height: var(--novelist-touch-target);
    }
  }

  /* --- Sidebar drawer --------------------------------------------------- */
  .touch-scrim {
    position: absolute;
    inset: 0;
    z-index: 80;
    padding: 0;
    border: 0;
    background: color-mix(in srgb, #000 32%, transparent);
    cursor: default;
    -webkit-tap-highlight-color: transparent;
  }
  .sidebar-drawer {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 90;
    display: flex;
    flex-direction: column;
    width: min(340px, 86vw);
    max-width: 100%;
    background: var(--novelist-sidebar-bg);
    box-shadow: 0 0 24px color-mix(in srgb, #000 22%, transparent);
    transform: translateX(-105%);
    visibility: hidden;
    transition: transform 180ms ease-out, visibility 0s linear 180ms;
    padding-left: env(safe-area-inset-left, 0px);
  }
  .sidebar-drawer-open {
    /* `none`, not translateX(0): a transformed ancestor would become the
       containing block of the sidebar's fixed-position menus. */
    transform: none;
    visibility: visible;
    transition: transform 180ms ease-out, visibility 0s;
  }
  .sidebar-drawer > :global(*) {
    flex: 1;
    min-height: 0;
  }
  @media (prefers-reduced-motion: reduce) {
    .sidebar-drawer,
    .sidebar-drawer-open {
      transition: none;
    }
  }

  /* --- Right panel sheet ------------------------------------------------ */
  .panel-sheet {
    position: absolute;
    top: 0;
    right: 0;
    bottom: 0;
    z-index: 70;
    display: flex;
    flex-direction: column;
    width: min(420px, 92%);
    background: var(--novelist-bg);
    border-left: 1px solid var(--novelist-border);
    box-shadow: -8px 0 24px color-mix(in srgb, #000 14%, transparent);
    padding-right: env(safe-area-inset-right, 0px);
  }
  .panel-sheet-full {
    left: 0;
    width: auto;
    border-left: 0;
    box-shadow: none;
    padding-left: env(safe-area-inset-left, 0px);
  }
  .panel-sheet-header {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: var(--novelist-touch-target);
    padding: 0 4px 0 14px;
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
    background: var(--novelist-bg-secondary);
  }
  .panel-sheet-title {
    flex: 1;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 14px;
    font-weight: 600;
    color: var(--novelist-text);
  }
  .panel-sheet-close {
    flex: 0 0 var(--novelist-touch-target);
    width: var(--novelist-touch-target);
    height: var(--novelist-touch-target);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
  }
  .panel-sheet-close:active,
  .panel-sheet-close:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-text);
  }
  .panel-sheet-close:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--novelist-accent) 45%, transparent);
    outline-offset: -2px;
  }
  .panel-sheet-body {
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: hidden;
  }
  .panel-sheet-body > :global(div) {
    min-height: 0;
    overflow: auto;
  }
  .panel-sheet-scroll {
    flex: 1;
    overflow-y: auto;
    -webkit-overflow-scrolling: touch;
  }
</style>
