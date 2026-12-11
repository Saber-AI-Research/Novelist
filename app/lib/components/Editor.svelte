<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { EditorView, lineNumbers, highlightActiveLine } from '@codemirror/view';
  import type { Extension, EditorState } from '@codemirror/state';
  import {
    createEditorExtensions,
    createEditorState,
    highlightMatchCompartment,
    lineNumbersCompartment,
    proseFocusCompartment,
    typewriterCompartment,
    reconfigureEditorState,
  } from '$lib/editor/setup';
  import { typewriterPlugin, lineFocusPlugin, createProseFocusExtension } from '$lib/editor/zen';
  import { bookMetaStore } from '$lib/stores/book-meta.svelte';
  import { highlightSelectionMatches } from '@codemirror/search';
  import { tabsStore, registerEditorView, unregisterEditorView, saveEditorState, getSavedEditorState, getSavedEditorScrollSnapshot, getEditorView } from '$lib/stores/tabs.svelte';
  import { focusOpenedEditor } from '$lib/editor/focus-after-open';
  import { EditorSelection, Transaction, type StateEffect } from '@codemirror/state';
  import { agentEditAnnotation, remoteChangeAnnotation } from '$lib/editor/annotations';
  import { FILE_SIZE_LARGE, FILE_SIZE_READONLY, LARGE_DOC_LINES } from '$lib/editor/size-tiers';
  import { projectStore } from '$lib/stores/project.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { platform } from '$lib/stores/platform.svelte';
  import { requestStartRename } from '$lib/components/sidebar-events';
  import { commands } from '$lib/ipc/commands';
  import { save as saveDialog, ask, message } from '@tauri-apps/plugin-dialog';
  import { isScratchFile } from '$lib/utils/scratch';
  import { invoke } from '@tauri-apps/api/core';
  import { i18n, t } from '$lib/i18n';
  import { countDocWords, countWordDelta } from '$lib/utils/doc-wordcount';
  import { countWords } from '$lib/utils/wordcount';
  import { extractHeadings, type HeadingItem } from '$lib/editor/outline';
import {
  setWysiwygImageDocumentDir,
  setWysiwygProjectDir,
  setWysiwygRenderImages,
} from '$lib/editor/wysiwyg';
  import { setSlashCommandI18n } from '$lib/editor/slash-commands';
  import { isImeComposing } from '$lib/editor/ime-guard';
  import { pathBasename, pathDirname, pathJoin, pathStartsWithChild } from '$lib/utils/path';
  import { registerRenameFlushProvider } from '$lib/services/rename-coordinator';
  import { registerProjectSwitchFlushProvider } from '$lib/services/project-switch-coordinator';
  import { writeDraftNoteStrict } from '$lib/services/draft-notes';
  import { splitDocument } from '$lib/services/document-split';
  import { buildRecoveryDiff, type RecoveryDiffHunk } from '$lib/utils/recovery-diff';

  interface Props {
    paneId?: string;
    wordCount?: number;
    cursorLine?: number;
    cursorCol?: number;
    headings?: HeadingItem[];
  }

  // --- Three-tier thresholds (shared with the agent bridge) ---

  let {
    paneId,
    wordCount = $bindable(0),
    cursorLine = $bindable(1),
    cursorCol = $bindable(1),
    headings = $bindable<HeadingItem[]>([]),
  }: Props = $props();

  let effectivePaneId = $derived(paneId ?? tabsStore.activePaneId);
  let editorContainer: HTMLDivElement;
  let view: EditorView | null = null;
  let autoFocusFrame: number | undefined;
  let currentTabId: string | null = null;
  let currentTabFilePath: string | null = null;
  let currentTabVersion: number = -1;
  let currentZenMode: boolean = false;
  let positionPersistTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanupScrollListener: (() => void) | null = null;
  let isReadOnly = $state(false);
  let readOnlyFileSize = $state(0);
  let statsTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingLoadAfterComposition = false;
  // Re-entrancy guard for saveCurrentFile, so a repeated Cmd+S doesn't open a
  // second Save As picker or error dialog. Writes of one file are serialized
  // by `tabsStore.saveTab`.
  let isSaving = false;
  let splitting = $state(false);
  let splitResult = $state<{ path: string; error: boolean; message: string } | null>(null);

  // Recovery banner state (replaces modal dialog for better UX)
  let recoveryAvailable = $state(false);
  let recoveryContent = $state<string | null>(null);
  let recoveryBaseContent = $state('');
  let recoveryDiffOpen = $state(false);
  let recoveryFilePath = $state<string | null>(null);
  let recoveryFileName = $state('');
  let recoveryDiff = $derived(
    recoveryAvailable && recoveryDiffOpen && recoveryContent !== null
      ? buildRecoveryDiff(recoveryBaseContent, recoveryContent)
      : null,
  );
  let recoveryCurrentWords = $derived(recoveryAvailable ? wordCount : 0);
  let recoveryDraftWords = $derived(
    recoveryAvailable && recoveryContent !== null ? countWords(recoveryContent) : 0,
  );
  let recoveryWordsDelta = $derived(recoveryDraftWords - recoveryCurrentWords);

  function formatRecoveryCount(value: number): string {
    return new Intl.NumberFormat(i18n.locale).format(value);
  }

  function formatRecoveryHunkLocation(hunk: RecoveryDiffHunk): string {
    const start = hunk.oldCount > 0 ? hunk.oldStart : hunk.newStart;
    const count = hunk.oldCount > 0 ? hunk.oldCount : Math.max(1, hunk.newCount);
    const end = start + count - 1;
    return end > start
      ? t('recovery.hunkRange', { start, end })
      : t('recovery.hunkSingleLine', { line: start });
  }

  // Session tracking for writing stats. We only count *gross additions* across
  // a session: each time the debounced word-count sample increases vs. the
  // previous sample, the positive diff is added to `sessionWordsAdded`.
  // Deletions are ignored, so typing 100 then deleting 50 records 100 (typing
  // effort), not 50 (net), and never produces a negative day total.
  let sessionStartTime: number | null = null;
  let sessionWordsAdded = 0;
  let sessionLastSampled = 0;
  let lastKnownWordCount = 0;
  // Exact word count of the live document, kept current per edit by
  // recounting only the touched lines (cheap even for very long documents).
  let liveWordCount = 0;

  /** Fold a fresh wordCount sample into the active session, if one is open. */
  function sampleSessionWords(currentCount: number) {
    if (sessionStartTime === null) return;
    const incremental = currentCount - sessionLastSampled;
    if (incremental > 0) sessionWordsAdded += incremental;
    sessionLastSampled = currentCount;
  }

  // Crash recovery: use a `.~recovery` suffix to separate from sidebar draft notes
  const RECOVERY_SUFFIX = '.~recovery';
  let pendingRecoveryWrite: Promise<void> | null = null;

  /** Write a crash-recovery draft for the current file content. */
  async function writeRecoveryDraft(filePath: string, content: string) {
    if (!projectStore.dirPath) return;
    pendingRecoveryWrite = writeDraftNoteStrict(projectStore.dirPath, filePath + RECOVERY_SUFFIX, content)
      .then(() => {})
      .finally(() => { pendingRecoveryWrite = null; });
    await pendingRecoveryWrite;
  }

  async function flushRecoveryForRename(oldPath: string) {
    const tab = getActiveTab();
    if (!tab || !view || !projectStore.dirPath) return;
    if (tab.filePath !== oldPath && !pathStartsWithChild(tab.filePath, oldPath)) return;
    if (tab.isDirty) await writeRecoveryDraft(tab.filePath, view.state.doc.toString());
    if (pendingRecoveryWrite) await pendingRecoveryWrite;
  }

  /** Delete the crash-recovery draft after a successful save. */
  async function clearRecoveryDraft(filePath: string) {
    if (!projectStore.dirPath) return;
    await commands.deleteDraftNote(projectStore.dirPath, filePath + RECOVERY_SUFFIX).catch(() => {});
  }

  /** Check for a crash-recovery draft and show a non-intrusive banner if found. */
  async function checkRecoveryDraft(filePath: string): Promise<void> {
    if (!projectStore.dirPath) return;
    const hasResult = await commands.hasDraftNote(projectStore.dirPath, filePath + RECOVERY_SUFFIX);
    if (hasResult.status !== 'ok' || !hasResult.data) return;

    const readResult = await commands.readDraftNote(projectStore.dirPath, filePath + RECOVERY_SUFFIX);
    if (readResult.status !== 'ok' || !readResult.data) return;

    const draftContent = readResult.data;
    // Only offer recovery if content differs from what's on disk (and still on the same tab)
    const tab = getActiveTab();
    if (!tab || tab.filePath !== filePath) return;
    if (draftContent === tab.content) {
      // Draft matches disk — clean it up silently
      await clearRecoveryDraft(filePath);
      return;
    }

    // Show recovery banner instead of modal dialog
    recoveryAvailable = true;
    recoveryContent = draftContent;
    recoveryBaseContent = view ? view.state.doc.toString() : tab.content;
    recoveryDiffOpen = false;
    recoveryFilePath = filePath;
    recoveryFileName = pathBasename(filePath) || filePath;
  }

  function toggleRecoveryDiff() {
    if (!recoveryDiffOpen && view) {
      recoveryBaseContent = view.state.doc.toString();
    }
    recoveryDiffOpen = !recoveryDiffOpen;
  }

  /** User chose to recover the draft from the banner. */
  function acceptRecovery() {
    if (recoveryContent && view && currentTabId) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: recoveryContent },
      });
      tabsStore.markDirty(currentTabId);
      wordCount = liveWordCount;
      lastKnownWordCount = wordCount;
      headings = extractHeadings(view.state);
    }
    if (recoveryFilePath) clearRecoveryDraft(recoveryFilePath);
    dismissRecoveryBanner();
  }

  /** User chose to discard the recovery draft. */
  function discardRecovery() {
    if (recoveryFilePath) clearRecoveryDraft(recoveryFilePath);
    dismissRecoveryBanner();
  }

  function dismissRecoveryBanner() {
    recoveryAvailable = false;
    recoveryContent = null;
    recoveryBaseContent = '';
    recoveryDiffOpen = false;
    recoveryFilePath = null;
    recoveryFileName = '';
  }

  function scrollToPosition(from: number) {
    if (!view) return;
    view.dispatch({
      selection: { anchor: Math.min(from, view.state.doc.length) },
      scrollIntoView: true,
    });
    view.focus();
  }

  function jumpToAbsoluteLine(absLine: number) {
    if (!view) return;
    if (absLine >= 1 && absLine <= view.state.doc.lines) {
      const line = view.state.doc.line(absLine);
      view.dispatch({
        selection: { anchor: line.from },
        scrollIntoView: true,
      });
      view.focus();
    }
  }

  export { scrollToPosition, jumpToAbsoluteLine, saveCurrentFile };

  function persistCurrentViewPosition() {
    if (positionPersistTimer) {
      clearTimeout(positionPersistTimer);
      positionPersistTimer = null;
    }
    if (!view || !currentTabId) return;
    tabsStore.captureViewPosition(currentTabId, currentTabFilePath ?? undefined);
  }

  function schedulePersistPosition() {
    if (positionPersistTimer) clearTimeout(positionPersistTimer);
    positionPersistTimer = setTimeout(() => {
      positionPersistTimer = null;
      persistCurrentViewPosition();
    }, 200);
  }

  function updateCursorInfo(v: EditorView) {
    const pos = v.state.selection.main.head;
    const line = v.state.doc.lineAt(pos);
    cursorLine = line.number;
    cursorCol = pos - line.from + 1;
  }

  function getActiveTab() {
    return tabsStore.getPaneActiveTab(effectivePaneId);
  }

  /**
   * Schedule stats update with a trailing-edge debounce.
   * Uses requestIdleCallback when available so stats computation
   * never blocks typing or scroll. Falls back to setTimeout.
   *
   * The word count itself is maintained per edit (`liveWordCount`); this
   * only publishes it, plus headings:
   * - < 2K lines: after 500ms idle
   * - 2K-5K lines: after 1s idle
   * - > 5K lines: after 2s idle, skipping the headings parse
   */
  let statsScheduled = false;
  function scheduleStatsUpdate(state: EditorState) {
    if (statsScheduled) return; // Don't reset — let the pending callback fire
    statsScheduled = true;

    const isLarge = state.doc.lines > LARGE_DOC_LINES;
    const isMedium = state.doc.lines > 2000;
    const delay = isLarge ? 2000 : isMedium ? 1000 : 500;

    const run = () => {
      statsScheduled = false;
      // Re-read the current view state (may have changed since scheduling)
      if (!view) return;
      const currentState = view.state;
      wordCount = liveWordCount;
      if (currentState.doc.lines <= LARGE_DOC_LINES) {
        headings = extractHeadings(currentState);
      }
      lastKnownWordCount = wordCount;
      sampleSessionWords(wordCount);
    };

    if (statsTimer) clearTimeout(statsTimer);
    statsTimer = setTimeout(() => {
      statsTimer = null;
      if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(run, { timeout: 200 });
      } else {
        run();
      }
    }, delay);
  }

  function flushWritingStats() {
    if (sessionStartTime === null) return;
    // Take one final sample so additions made since the last debounced update
    // (e.g. typing then immediately Cmd+S within 500ms) aren't lost.
    if (view) {
      lastKnownWordCount = liveWordCount;
      sampleSessionWords(liveWordCount);
    }
    const minutes = Math.max(1, Math.round((Date.now() - sessionStartTime) / 60000));
    const wordsAdded = sessionWordsAdded;
    // Reset session state before the async send so a re-entrant call doesn't
    // double-record.
    sessionStartTime = null;
    sessionWordsAdded = 0;
    // In single-file mode there's no project dir, so key stats by the file's
    // own path (the backend buckets stats by a hash of this value and treats a
    // file path as a single-chapter root).
    const statsRoot = projectStore.dirPath ?? getActiveTab()?.filePath ?? null;
    if (!statsRoot) return;
    if (wordsAdded === 0 && minutes < 2) return;
    if (wordsAdded > 0) bookMetaStore.addSessionWords(wordsAdded);
    invoke('record_writing_stats', {
      projectDir: statsRoot,
      wordDelta: wordsAdded,
      minutes,
    })
      .then(() => { void bookMetaStore.refreshTodayWords(); })
      .catch(e => console.warn('[Stats] Failed to record:', e));
  }

  function buildExtensions(fileSize: number, lineCount: number, filePath: string): Extension[] {
    const readOnly = fileSize >= FILE_SIZE_READONLY;
    const largeFile = fileSize >= FILE_SIZE_LARGE;
    const tallDoc = lineCount > LARGE_DOC_LINES;

    return createEditorExtensions({
      wysiwyg: !largeFile && !readOnly && !tallDoc,
      zen: uiStore.zenMode && !largeFile && !readOnly,
      largeFile: largeFile && !readOnly,
      tallDoc: tallDoc && !largeFile && !readOnly,
      readOnly,
      indentStyle: uiStore.editorSettings.indentStyle,
      highlightMatches: uiStore.editorSettings.highlightMatches,
      showLineNumbers: uiStore.editorSettings.showLineNumbers,
      focusMode: uiStore.editorSettings.focusMode,
      typewriterMode: uiStore.editorSettings.typewriterMode,
      imageDocumentDir: pathDirname(filePath),
    });
  }

  function buildUpdateListener(): Extension {
    return EditorView.updateListener.of((update) => {
      if (pendingLoadAfterComposition && !isImeComposing(update.view)) {
        pendingLoadAfterComposition = false;
        queueMicrotask(loadTab);
      }
      if (update.docChanged) {
        const delta = countWordDelta(update.startState.doc, update.state.doc, update.changes);
        liveWordCount += delta;
        // Agent edits (live bridge) are not the author's writing: move the
        // session baseline past them so daily statistics skip them.
        const isAgent = update.transactions.some(tr => tr.annotation(agentEditAnnotation));
        if (isAgent) {
          lastKnownWordCount += delta;
          if (sessionStartTime !== null) sessionLastSampled += delta;
        }
        const t = getActiveTab();
        if (t) {
          tabsStore.markDirty(t.id);

          // Cross-pane sync: propagate changes to other views of the same file
          const isRemote = update.transactions.some(tr => tr.annotation(remoteChangeAnnotation));
          if (!isRemote) {
            const otherTabs = tabsStore.findAllByPath(t.filePath);
            for (const other of otherTabs) {
              if (other.id === t.id) continue;
              const otherView = getEditorView(other.id);
              if (otherView) {
                otherView.dispatch({
                  changes: update.changes,
                  annotations: [
                    remoteChangeAnnotation.of(true),
                    Transaction.addToHistory.of(false),
                    ...(isAgent ? [agentEditAnnotation.of(true)] : []),
                  ],
                });
                tabsStore.markDirty(other.id);
              }
            }
          }
        }
        scheduleStatsUpdate(update.state);
        // Start session tracking on first keystroke. Pre-edit word count is
        // the baseline for the additions accumulator.
        if (sessionStartTime === null && !isAgent) {
          sessionStartTime = Date.now();
          sessionLastSampled = lastKnownWordCount;
          sessionWordsAdded = 0;
        }
      }
      if (update.selectionSet || update.docChanged || update.geometryChanged) {
        updateCursorInfo(update.view);
        if (update.selectionSet || update.docChanged) {
          const active = getActiveTab();
          if (active) active.cursorPosition = update.state.selection.main.head;
          schedulePersistPosition();
        }
      }
    });
  }

  async function saveCurrentFile() {
    if (isSaving) return;
    const tab = getActiveTab();
    if (!tab || !view) return;

    if (tab.externalConflict) {
      if (!tabsStore.isTabImeComposing(tab.id)) window.dispatchEvent(new CustomEvent('novelist-review-external-conflicts'));
      return;
    }

    // Cmd+S on a clean tab: nothing to write, but the user may have just
    // typed an H1 then triggered autosave (or come back to a placeholder
    // file from disk). Still run the H1-driven rename check so the
    // filename gets a chance to catch up. See spec
    // 2026-05-07-v0.2.4-rename-and-macros.md.
    if (!tab.isDirty) {
      if (!isScratchFile(tab.filePath)) {
        await tabsStore.tryRenameAfterSave(tab.filePath, view.state.doc.toString());
      }
      return;
    }

    isSaving = true;
    try {
      // Scratch files (pattern-based) → prompt Save As with rename. They
      // live in a hidden cache dir, so writing back to that path is never
      // what the user wants on Cmd+S.
      if (isScratchFile(tab.filePath)) {
        await saveAsRename(tab);
        return;
      }

      const savedPath = tab.filePath;
      const result = await tabsStore.saveTab(tab.id);
      if (result.status === 'saved') {
        clearRecoveryDraft(savedPath);
        if (recoveryFilePath === savedPath) dismissRecoveryBanner();
        flushWritingStats();
      } else if (result.status === 'error') {
        const errStr = result.error;
        // "Parent directory does not exist" is the explicit pre-check error
        // raised by write_file_inner when the folder really is gone. Bare
        // "No such file or directory" / "os error 2" is ambiguous — e.g. a
        // concurrent-writer race on the `.novelist-tmp` rename produces it
        // too — so we only trust the explicit message for the Save As
        // recovery prompt. Everything else becomes a non-blocking error
        // toast so the user can retry without being pushed into a file
        // picker they never asked for.
        console.error('[Save] Failed:', errStr);
        const parentMissing = errStr.includes('Parent directory does not exist');
        if (parentMissing) {
          const wantSaveAs = await ask(
            t('dialog.saveParentMissing', { path: savedPath }),
            {
              title: t('dialog.saveFailed'),
              kind: 'warning',
              okLabel: t('dialog.saveAs'),
              cancelLabel: t('dialog.cancel'),
            }
          );
          if (wantSaveAs) await saveAsRename(tab);
        } else {
          await message(errStr || t('dialog.saveFailedGeneric'), {
            title: t('dialog.saveFailed'),
            kind: 'error',
          });
        }
      }
    } finally {
      isSaving = false;
    }
  }

  /**
   * Save As / Rename: prompt user for a new file name and location. Mobile
   * has no free-form save location (files live in the project library), so
   * it renames in place through the sidebar's inline rename instead.
   */
  async function saveAsRename(tab: { id: string; filePath: string; content: string }) {
    if (platform.isMobile) {
      if (isScratchFile(tab.filePath) || !projectStore.dirPath) return;
      uiStore.revealSidebar();
      // The drawer must leave `inert` before the rename input can focus.
      await tick();
      requestStartRename(tab.filePath);
      return;
    }
    // Default to project dir if available, otherwise the file's own dir
    const defaultDir = projectStore.dirPath || pathDirname(tab.filePath);
    const savePath = await saveDialog({
      defaultPath: pathJoin(defaultDir, 'untitled.md'),
      filters: [{ name: 'Text files', extensions: ['md', 'markdown', 'txt', 'json', 'jsonl', 'csv'] }],
    });
    if (!savePath) return;

    // Read the tab's own editor now: typing may have continued while the
    // picker was open.
    tabsStore.syncFromView(tab.id);
    const content = tab.content;
    const oldPath = tab.filePath;
    await commands.registerWriteIgnore(savePath);
    const result = await commands.writeFile(savePath, content);
    if (result.status !== 'ok') {
      console.error('[Save As] Failed:', result.error);
      await message(String(result.error ?? '') || t('dialog.saveFailedGeneric'), {
        title: t('dialog.saveFailed'),
        kind: 'error',
      });
      return;
    }
    // The scratch file in the app cache is superseded by the saved copy.
    if (isScratchFile(oldPath)) {
      commands.deleteScratchFile(oldPath).catch(() => {});
    }
    await tabsStore.retargetTabPath(tab.id, savePath);
    tabsStore.markWritten(savePath, content);
    // Refresh sidebar if in project mode
    if (projectStore.dirPath) {
      const filesResult = await commands.listDirectory(projectStore.dirPath, null);
      if (filesResult.status === 'ok') projectStore.updateFiles(filesResult.data);
    }
    flushWritingStats();
  }

  /** Rename current file (Cmd+Shift+R) — always shows Save As dialog. */
  export async function renameCurrentFile() {
    const tab = getActiveTab();
    if (!tab || !view) return;
    await saveAsRename(tab);
  }

  /** Split a large read-only file into chapters based on H1 headings */
  async function splitIntoChunks() {
    const tab = getActiveTab();
    if (!view || !tab || splitting) return;
    const projectDir = projectStore.dirPath;
    const parent = projectDir || pathDirname(tab.filePath);
    if (!parent) return;
    const doc = view.state.doc;
    const sourcePath = tab.filePath;
    splitting = true;
    splitResult = null;
    try {
      const result = await splitDocument(parent, tab.fileName, doc);
      const directory = result.directory ? pathBasename(result.directory) : '';
      const successKey = result.files.length === 1 ? 'editor.splitResultOne' : 'editor.splitResult';
      const partialKey = result.files.length === 1 ? 'editor.splitPartialOne' : 'editor.splitPartial';
      const text = result.error
        ? t(result.files.length ? partialKey : 'editor.splitFailed', { count: result.files.length, directory, error: result.error })
        : t(successKey, { count: result.files.length, directory });
      splitResult = { path: sourcePath, error: !!result.error, message: text };
      if (projectDir && projectStore.dirPath === projectDir) {
        await projectStore.refreshFolder(projectDir);
      }
    } finally {
      splitting = false;
    }
  }



  // --- Tab lifecycle ---

  function cleanupCurrentView(discardState = false) {
    if (autoFocusFrame !== undefined) cancelAnimationFrame(autoFocusFrame);
    autoFocusFrame = undefined;
    if (positionPersistTimer) {
      clearTimeout(positionPersistTimer);
      positionPersistTimer = null;
    }
    cleanupScrollListener?.();
    cleanupScrollListener = null;
    flushWritingStats();
    if (view && currentTabId) {
      if (!discardState) {
        tabsStore.captureViewPosition(currentTabId, currentTabFilePath ?? undefined);
      }
      // A closed tab keeps no state: storing it would only leak.
      if (!discardState && tabsStore.findTab(currentTabId)) saveEditorState(currentTabId, view.state);
      if (!discardState && !isReadOnly) {
        // syncFromView now compares content before marking dirty,
        // so scroll-only sessions won't trigger false dirty flags.
        tabsStore.syncFromView(currentTabId);
      }
      unregisterEditorView(currentTabId);
    }
    if (view) {
      view.destroy();
      view = null;
    }
    isReadOnly = false;
    if (typeof window !== 'undefined') {
      delete (window as any).__novelist_view;
      delete (window as any).__novelist_save;
    }
  }

  function loadTab() {
    const tab = getActiveTab();
    if (!tab) {
      cleanupCurrentView();
      currentTabId = null;
      currentTabFilePath = null;
      currentTabVersion = -1;
      return;
    }

    if (tab.id === currentTabId && tab.version === currentTabVersion && currentZenMode === uiStore.zenMode && view) return;

    if (view && isImeComposing(view)) {
      pendingLoadAfterComposition = true;
      return;
    }

    setWysiwygProjectDir(projectStore.dirPath ?? '');
    // Image rendering: off for novel template projects, on otherwise (respects user setting)
    const isNovelTemplate = projectStore.config?.project?.type === 'novel';
    setWysiwygRenderImages(isNovelTemplate ? false : uiStore.editorSettings.renderImages);

    const discardStaleView = tab.id === currentTabId && tab.version !== currentTabVersion;
    cleanupCurrentView(discardStaleView);
    currentTabId = tab.id;
    currentTabFilePath = tab.filePath;
    currentTabVersion = tab.version;
    currentZenMode = uiStore.zenMode;
    // The same file may be live in another pane with edits this tab missed.
    tabsStore.adoptLiveSiblingContent(tab.id);

    const fileEntry = projectStore.files.find(f => f.path === tab.filePath);
    const fileSize = fileEntry?.size ?? tab.content.length;
    let lineCount = 0;
    for (let i = 0; i < tab.content.length; i++) {
      if (tab.content[i] === '\n') lineCount++;
    }
    lineCount += 1;

    isReadOnly = fileSize >= FILE_SIZE_READONLY;
    readOnlyFileSize = fileSize;

    const extensions = [
      ...buildExtensions(fileSize, lineCount, tab.filePath),
      buildUpdateListener(),
      // Cmd+S and Cmd+W are intentionally NOT bound here — both are owned by
      // the window-level handler in App.svelte. Binding them a second time in
      // a CM6 keymap dispatches the command twice per keypress: two racing
      // saveCurrentFile calls share the same `{path}.novelist-tmp` name, so
      // the first rename consumes the temp and the second fails with ENOENT
      // ("rename … No such file or directory"), which the error path then
      // wrongly reports as "parent directory missing" and pops Save As.
      // Two close-tab dispatches stack two "save before close?" dialogs.
    ];

    const savedState = getSavedEditorState(tab.id);
    if (savedState) {
      // Restore saved state (preserves undo history + selection) and viewport scroll snapshot
      const scrollTo =
        getSavedEditorScrollSnapshot(tab.id) ??
        tabsStore.getRememberedFilePosition(tab.filePath)?.scrollSnapshot;
      view = new EditorView({
        state: reconfigureEditorState(savedState, extensions),
        parent: editorContainer,
        ...(scrollTo ? { scrollTo } : {}),
      });
    } else {
      const rememberedMem = tab.justCreated
        ? undefined
        : tabsStore.getRememberedFilePosition(tab.filePath);
      const remembered = rememberedMem ?? (
        tab.justCreated ? null : projectStore.getFilePosition(tab.filePath)
      );
      const docLen = tab.content.length;
      const initialSelection = remembered
        ? EditorSelection.single(
            Math.max(0, Math.min(docLen, remembered.anchor)),
            Math.max(0, Math.min(docLen, remembered.head)),
          )
        : undefined;
      let scrollTo: StateEffect<unknown> | undefined;
      if (remembered) {
        if (rememberedMem?.scrollSnapshot && rememberedMem.docLength === docLen) {
          scrollTo = rememberedMem.scrollSnapshot;
        } else if (remembered.scrollTop > 0) {
          const topPos = Math.max(0, Math.min(docLen, remembered.topPos));
          scrollTo = EditorView.scrollIntoView(topPos, { y: 'start', yMargin: 0 });
        } else if (remembered.head > 0) {
          const headPos = Math.max(0, Math.min(docLen, remembered.head));
          scrollTo = EditorView.scrollIntoView(headPos, { y: 'nearest' });
        }
      }
      const state = createEditorState(tab.content, extensions, initialSelection);
      view = new EditorView({
        state,
        parent: editorContainer,
        ...(scrollTo ? { scrollTo } : {}),
      });
    }
    setWysiwygImageDocumentDir(view, pathDirname(tab.filePath));
    registerEditorView(tab.id, view);
    const scroller = view.scrollDOM;
    const onScrollerScroll = () => {
      const active = getActiveTab();
      if (active) active.scrollPosition = Math.max(0, Math.round(scroller.scrollTop));
      schedulePersistPosition();
    };
    scroller.addEventListener('scroll', onScrollerScroll, { passive: true });
    cleanupScrollListener = () => scroller.removeEventListener('scroll', onScrollerScroll);
    // Auto-focus the editor so the user can type immediately — unless they
    // already moved on to a text field. The view mounts after an async read
    // and a lazy chunk load, so it can land after e.g. a sidebar double-click
    // has opened the inline rename input; taking focus would blur (commit)
    // that rename and send the next keystrokes into the document instead.
    const openedView = view;
    autoFocusFrame = requestAnimationFrame(() => {
      autoFocusFrame = undefined;
      if (view === openedView) {
        const prevTop = openedView.scrollDOM.scrollTop;
        const prevLeft = openedView.scrollDOM.scrollLeft;
        focusOpenedEditor(openedView);
        if (openedView.scrollDOM.scrollTop !== prevTop) openedView.scrollDOM.scrollTop = prevTop;
        if (openedView.scrollDOM.scrollLeft !== prevLeft) openedView.scrollDOM.scrollLeft = prevLeft;
      }
    });

    (window as any).__novelist_view = view;
    (window as any).__novelist_save = saveCurrentFile;

    liveWordCount = countDocWords(view.state.doc);
    wordCount = liveWordCount;
    // Skip the full-tree heading parse for very long documents.
    headings = view.state.doc.lines > LARGE_DOC_LINES ? [] : extractHeadings(view.state);
    lastKnownWordCount = wordCount;
    updateCursorInfo(view);

    // Check for crash recovery draft (async, shows banner if found)
    dismissRecoveryBanner(); // Clear any previous banner
    if (!savedState && !isReadOnly && projectStore.dirPath) {
      checkRecoveryDraft(tab.filePath);
    }
  }

  $effect(() => {
    const _tab = tabsStore.getPaneActiveTab(effectivePaneId);
    const _version = _tab?.version;
    const _zen = uiStore.zenMode;
    if (editorContainer) {
      loadTab();
    }
  });

  // Dynamically toggle highlight matches without reloading the tab
  $effect(() => {
    const enabled = uiStore.editorSettings.highlightMatches;
    if (view) {
      if (isImeComposing(view)) return;
      view.dispatch({
        effects: highlightMatchCompartment.reconfigure(
          enabled ? highlightSelectionMatches() : []
        ),
      });
    }
  });

  // Dynamically toggle gutter line numbers & active line highlight
  $effect(() => {
    const enabled = uiStore.editorSettings.showLineNumbers;
    if (view && !isReadOnly) {
      if (isImeComposing(view)) return;
      const isLarge = view.state.doc.length >= FILE_SIZE_LARGE;
      view.dispatch({
        effects: lineNumbersCompartment.reconfigure(
          enabled ? (isLarge ? lineNumbers() : [lineNumbers(), highlightActiveLine()]) : [],
        ),
      });
    }
  });

  // Dynamically reconfigure prose focus highlighting without reloading the tab
  $effect(() => {
    const mode = uiStore.editorSettings.focusMode;
    const zen = uiStore.zenMode;
    if (view && !isReadOnly && view.state.doc.length < FILE_SIZE_LARGE) {
      if (isImeComposing(view)) return;
      view.dispatch({
        effects: proseFocusCompartment.reconfigure(
          zen ? lineFocusPlugin : createProseFocusExtension(mode),
        ),
      });
    }
  });

  // Dynamically reconfigure typewriter scroll centering
  $effect(() => {
    const enabled = uiStore.editorSettings.typewriterMode;
    const zen = uiStore.zenMode;
    if (view && !isReadOnly && view.state.doc.length < FILE_SIZE_LARGE) {
      if (isImeComposing(view)) return;
      view.dispatch({
        effects: typewriterCompartment.reconfigure(
          zen || enabled ? typewriterPlugin : [],
        ),
      });
    }
  });

  // Transient HUD pill when the user toggles Focus / Typewriter aids
  let aidHudText = $state<string | null>(null);
  let aidHudTimer: ReturnType<typeof setTimeout> | null = null;
  let lastHudFocus = uiStore.editorSettings.focusMode;
  let lastHudTypewriter = uiStore.editorSettings.typewriterMode;
  let lastHudGuide = uiStore.editorSettings.typewriterGuide;

  function showAidHud(message: string) {
    if (paneId && paneId !== tabsStore.activePaneId) return;
    aidHudText = message;
    if (aidHudTimer) clearTimeout(aidHudTimer);
    aidHudTimer = setTimeout(() => {
      aidHudText = null;
      aidHudTimer = null;
    }, 1400);
  }

  $effect(() => {
    const focusMode = uiStore.editorSettings.focusMode;
    if (focusMode !== lastHudFocus) {
      lastHudFocus = focusMode;
      showAidHud(t(`surface.focus.${focusMode}`));
    }
  });

  $effect(() => {
    const typewriterMode = uiStore.editorSettings.typewriterMode;
    if (typewriterMode !== lastHudTypewriter) {
      lastHudTypewriter = typewriterMode;
      showAidHud(t(typewriterMode ? 'surface.typewriter.on' : 'surface.typewriter.off'));
    }
  });

  $effect(() => {
    const guide = uiStore.editorSettings.typewriterGuide;
    if (guide !== lastHudGuide) {
      lastHudGuide = guide;
      if (uiStore.editorSettings.typewriterMode) {
        showAidHud(t(guide ? 'surface.typewriter.guideOn' : 'surface.typewriter.guideOff'));
      }
    }
  });

  onMount(() => {
    const unregisterRenameFlush = registerRenameFlushProvider(flushRecoveryForRename);
    const unregisterProjectSwitchFlush = registerProjectSwitchFlushProvider(async () => {
      persistCurrentViewPosition();
    });
    // Initialize slash command i18n labels
    const slashLabels = new Map([
      ['heading1', { label: t('slash.heading1'), description: t('slash.heading1.desc') }],
      ['heading2', { label: t('slash.heading2'), description: t('slash.heading2.desc') }],
      ['heading3', { label: t('slash.heading3'), description: t('slash.heading3.desc') }],
      ['bulletList', { label: t('slash.bulletList'), description: t('slash.bulletList.desc') }],
      ['numberedList', { label: t('slash.numberedList'), description: t('slash.numberedList.desc') }],
      ['taskList', { label: t('slash.taskList'), description: t('slash.taskList.desc') }],
      ['codeBlock', { label: t('slash.codeBlock'), description: t('slash.codeBlock.desc') }],
      ['quote', { label: t('slash.quote'), description: t('slash.quote.desc') }],
      ['divider', { label: t('slash.divider'), description: t('slash.divider.desc') }],
      ['image', { label: t('slash.image'), description: t('slash.image.desc') }],
      ['table', { label: t('slash.table'), description: t('slash.table.desc') }],
      ['math', { label: t('slash.math'), description: t('slash.math.desc') }],
      ['callout', { label: t('slash.callout'), description: t('slash.callout.desc') }],
    ]);
    setSlashCommandI18n(slashLabels);

    loadTab();

    // Crash-recovery draft: saves content to a recovery draft periodically
    // when the document is dirty, so edits survive crashes/force-quits.
    const recoveryDraftIntervalId = setInterval(() => {
      const tab = getActiveTab();
      if (!tab || !tab.isDirty || !view || !projectStore.dirPath) return;
      const content = view.state.doc.toString();
      writeRecoveryDraft(tab.filePath, content).catch(
        e => console.warn('[Recovery] Failed to write draft:', e),
      );
    }, 90_000);

    return () => {
      unregisterRenameFlush();
      unregisterProjectSwitchFlush();
      clearInterval(recoveryDraftIntervalId);
      if (statsTimer) clearTimeout(statsTimer);
      if (aidHudTimer) clearTimeout(aidHudTimer);
      cleanupCurrentView();
    };
  });
</script>

<div class="flex flex-col h-full w-full">
  {#if recoveryAvailable}
    <div
      data-testid="recovery-banner"
      class="recovery-banner shrink-0"
      role="region"
      aria-label={t('recovery.bannerMessage', { fileName: recoveryFileName })}
    >
      <div class="recovery-banner-row">
        <div class="recovery-banner-copy">
          <div class="recovery-banner-title-row">
            <span class="recovery-dot" aria-hidden="true"></span>
            <span class="recovery-banner-title">{t('recovery.bannerMessage', { fileName: recoveryFileName })}</span>
          </div>
          <p class="recovery-banner-hint">
            {t('recovery.bannerHint', {
              currentWords: formatRecoveryCount(recoveryCurrentWords),
              draftWords: formatRecoveryCount(recoveryDraftWords),
            })}
          </p>
        </div>
        <div class="recovery-banner-actions">
          <button
            type="button"
            data-testid="recovery-toggle-diff"
            class="novelist-btn novelist-btn-ghost novelist-btn-sm recovery-toggle-btn"
            aria-expanded={recoveryDiffOpen}
            onclick={toggleRecoveryDiff}
          >
            <span>{t(recoveryDiffOpen ? 'recovery.hideDiff' : 'recovery.viewDiff')}</span>
            <svg
              class="recovery-chevron"
              class:is-open={recoveryDiffOpen}
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
            >
              <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            data-testid="recovery-discard"
            class="novelist-btn novelist-btn-sm recovery-choice-btn is-current"
            title={t('recovery.keepCurrentHint')}
            onclick={discardRecovery}
          >
            <span class="recovery-version-dot is-current" aria-hidden="true"></span>
            <span>{t('recovery.keepCurrent')}</span>
          </button>
          <button
            type="button"
            data-testid="recovery-accept"
            class="novelist-btn novelist-btn-sm recovery-choice-btn is-draft"
            title={t('recovery.keepDraftHint')}
            onclick={acceptRecovery}
          >
            <span class="recovery-version-dot is-draft" aria-hidden="true"></span>
            <span>{t('recovery.keepDraft')}</span>
          </button>
        </div>
      </div>
      {#if recoveryDiffOpen && recoveryDiff}
        <div data-testid="recovery-diff-panel" class="recovery-diff-panel">
          <div class="recovery-version-grid">
            <div data-testid="recovery-card-current" class="recovery-version-card is-current">
              <div class="recovery-card-head">
                <span class="recovery-card-badge is-current">{t('recovery.currentLabel')}</span>
                <span class="recovery-card-tag">{t('recovery.currentTag')}</span>
                <span class="recovery-card-words">{t('recovery.words', { count: formatRecoveryCount(recoveryCurrentWords) })}</span>
              </div>
              <p class="recovery-card-rule">{t('recovery.currentRule')}</p>
            </div>
            <div data-testid="recovery-card-draft" class="recovery-version-card is-draft">
              <div class="recovery-card-head">
                <span class="recovery-card-badge is-draft">{t('recovery.draftLabel')}</span>
                <span class="recovery-card-tag">{t('recovery.draftTag')}</span>
                <span class="recovery-card-words">
                  {t('recovery.words', { count: formatRecoveryCount(recoveryDraftWords) })}
                  {#if recoveryWordsDelta > 0}
                    <span class="recovery-words-delta">({t('recovery.wordsDeltaPlus', { count: formatRecoveryCount(recoveryWordsDelta) })})</span>
                  {:else if recoveryWordsDelta < 0}
                    <span class="recovery-words-delta">({t('recovery.wordsDeltaMinus', { count: formatRecoveryCount(Math.abs(recoveryWordsDelta)) })})</span>
                  {/if}
                </span>
              </div>
              <p class="recovery-card-rule">{t('recovery.draftRule')}</p>
            </div>
          </div>
          <div class="recovery-diff-body">
            {#if recoveryDiff.hunks.length === 0}
              <div class="recovery-diff-empty">{t('recovery.diffNoChanges')}</div>
            {:else}
              {#each recoveryDiff.hunks as hunk, hunkIdx}
                <div class="recovery-diff-hunk">
                  <span>{formatRecoveryHunkLocation(hunk)}</span>
                  <span>
                    {recoveryDiff.hunks.length === 1
                      ? t('recovery.hunkTotalOne')
                      : t('recovery.hunkCounter', { index: hunkIdx + 1, total: recoveryDiff.hunks.length })}
                  </span>
                </div>
                {#each hunk.rows as row}
                  <div
                    class="recovery-diff-row"
                    class:is-current={row.kind === 'removed'}
                    class:is-draft={row.kind === 'added'}
                    class:is-context={row.kind === 'context'}
                  >
                    <span class="recovery-diff-ln" aria-hidden="true">
                      {row.kind === 'added' ? (row.newLine ?? '') : (row.oldLine ?? '')}
                    </span>
                    <span class="recovery-diff-origin">
                      {#if row.kind === 'removed'}
                        <span class="recovery-row-pill is-current">{t('recovery.currentRowBadge')}</span>
                      {:else if row.kind === 'added'}
                        <span class="recovery-row-pill is-draft">{t('recovery.draftRowBadge')}</span>
                      {/if}
                    </span>
                    <span class="recovery-diff-text">
                      {#if row.spans}
                        {#each row.spans as part}
                          <span
                            class:recovery-span-current={part.kind === 'removed'}
                            class:recovery-span-draft={part.kind === 'added'}
                          >{part.text}</span>
                        {/each}
                      {:else}
                        {row.text}
                      {/if}
                    </span>
                  </div>
                {/each}
              {/each}
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {/if}
  {#if isReadOnly}
    <div data-testid="readonly-banner" class="shrink-0 flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs" style="background: color-mix(in srgb, var(--novelist-accent) 15%, var(--novelist-bg)); color: var(--novelist-text); border-bottom: 1px solid var(--novelist-border);">
      <span class="flex-1 min-w-0">{t('editor.readOnly', { size: (readOnlyFileSize / 1024 / 1024).toFixed(1) })}</span>
      <button
        type="button"
        class="split-chunks-button px-2 py-0.5 rounded text-xs cursor-pointer"
        style="background: var(--novelist-accent); color: var(--novelist-on-accent);"
        disabled={splitting}
        aria-busy={splitting}
        onclick={splitIntoChunks}
      >{t(splitting ? 'editor.splitting' : 'editor.splitChunks')}</button>
      {#if splitResult && splitResult.path === getActiveTab()?.filePath}
        <p class="split-result w-full" data-testid="split-result" role={splitResult.error ? 'alert' : 'status'}>{splitResult.message}</p>
      {/if}
    </div>
  {/if}
  <div class="flex-1 min-h-0 w-full relative">
    {#if uiStore.editorSettings.typewriterMode && uiStore.editorSettings.typewriterGuide && !uiStore.zenMode}
      <div class="typewriter-guide-line" data-testid="typewriter-guide-line" aria-hidden="true"></div>
    {/if}
    {#if aidHudText}
      <div class="writing-aid-hud" data-testid="writing-aid-hud" role="status" aria-live="polite">
        <span>{aidHudText}</span>
      </div>
    {/if}
    <div class="manuscript-editor-host h-full w-full" data-testid="editor-container" bind:this={editorContainer}></div>
  </div>
</div>

<style>
  .split-result { overflow-wrap: anywhere; }
  .split-chunks-button:disabled { opacity: 0.6; cursor: default; }
  .recovery-banner {
    --recovery-current: color-mix(in srgb, #3b82b8 56%, var(--novelist-text));
    --recovery-draft: color-mix(in srgb, #c97a16 60%, var(--novelist-text));
    background: color-mix(in srgb, var(--recovery-draft) 6%, var(--novelist-sheet-bg, var(--novelist-bg)));
    color: var(--novelist-text);
    border-bottom: 1px solid var(--novelist-border);
  }
  .recovery-banner-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    padding: 8px 14px;
    font-size: 12px;
  }
  .recovery-banner-copy {
    flex: 1 1 280px;
    min-width: 0;
  }
  .recovery-banner-title-row {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .recovery-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--recovery-draft);
    flex-shrink: 0;
  }
  .recovery-banner-title {
    font-weight: 600;
    color: var(--novelist-text);
    overflow-wrap: anywhere;
  }
  .recovery-banner-hint {
    margin: 2px 0 0 14px;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--novelist-text-secondary);
    overflow-wrap: anywhere;
    font-variant-numeric: tabular-nums;
  }
  .recovery-banner-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .recovery-toggle-btn {
    gap: 5px;
  }
  .recovery-toggle-btn:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 1px;
  }
  .recovery-chevron {
    transition: transform 160ms ease;
    flex-shrink: 0;
  }
  .recovery-chevron.is-open {
    transform: rotate(180deg);
  }
  @media (prefers-reduced-motion: reduce) {
    .recovery-chevron {
      transition: none;
    }
  }
  .recovery-choice-btn {
    gap: 6px;
    font-weight: 500;
  }
  .recovery-choice-btn:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 1px;
  }
  .recovery-choice-btn.is-current {
    background: color-mix(in srgb, var(--recovery-current) 8%, var(--novelist-bg));
    color: var(--novelist-text);
    border-color: color-mix(in srgb, var(--recovery-current) 34%, var(--novelist-border));
  }
  .recovery-choice-btn.is-current:not(:disabled):hover {
    background: color-mix(in srgb, var(--recovery-current) 16%, var(--novelist-bg));
    border-color: color-mix(in srgb, var(--recovery-current) 55%, var(--novelist-border));
  }
  .recovery-choice-btn.is-draft {
    background: color-mix(in srgb, var(--recovery-draft) 11%, var(--novelist-bg));
    color: var(--novelist-text);
    border-color: color-mix(in srgb, var(--recovery-draft) 40%, var(--novelist-border));
  }
  .recovery-choice-btn.is-draft:not(:disabled):hover {
    background: color-mix(in srgb, var(--recovery-draft) 20%, var(--novelist-bg));
    border-color: color-mix(in srgb, var(--recovery-draft) 60%, var(--novelist-border));
  }
  .recovery-version-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .recovery-version-dot.is-current {
    background: var(--recovery-current);
  }
  .recovery-version-dot.is-draft {
    background: var(--recovery-draft);
  }
  .recovery-diff-panel {
    border-top: 1px solid var(--novelist-border);
    background: var(--novelist-sheet-bg, var(--novelist-bg));
  }
  .recovery-version-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 8px;
    padding: 8px 14px;
    background: var(--novelist-bg-secondary);
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
  }
  .recovery-version-card {
    padding: 8px 11px;
    border-radius: 5px;
    border: 1px solid var(--novelist-border);
    background: var(--novelist-bg);
  }
  .recovery-version-card.is-current {
    background: color-mix(in srgb, var(--recovery-current) 4%, var(--novelist-bg));
    border-color: color-mix(in srgb, var(--recovery-current) 30%, var(--novelist-border));
  }
  .recovery-version-card.is-draft {
    background: color-mix(in srgb, var(--recovery-draft) 5%, var(--novelist-bg));
    border-color: color-mix(in srgb, var(--recovery-draft) 34%, var(--novelist-border));
  }
  .recovery-card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .recovery-card-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.4;
  }
  .recovery-card-badge.is-current {
    background: color-mix(in srgb, var(--recovery-current) 14%, transparent);
    color: var(--recovery-current);
  }
  .recovery-card-badge.is-draft {
    background: color-mix(in srgb, var(--recovery-draft) 15%, transparent);
    color: var(--recovery-draft);
  }
  .recovery-card-tag {
    font-size: 11px;
    color: var(--novelist-text-secondary);
  }
  .recovery-card-words {
    margin-left: auto;
    font-size: 11px;
    font-weight: 500;
    color: var(--novelist-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .recovery-words-delta {
    color: var(--recovery-draft);
    font-weight: 600;
  }
  .recovery-card-rule {
    margin: 4px 0 0;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--novelist-text-secondary);
  }
  .recovery-diff-body {
    max-height: min(40vh, 300px);
    overflow-y: auto;
    font-size: 12px;
    line-height: 1.65;
  }
  .recovery-diff-empty {
    padding: 14px;
    color: var(--novelist-text-secondary);
    text-align: center;
  }
  .recovery-diff-hunk {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 14px;
    background: var(--novelist-bg-secondary);
    border-top: 1px solid var(--novelist-border-subtle, var(--novelist-border));
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
    color: var(--novelist-text-secondary);
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  .recovery-diff-hunk:first-child {
    border-top: none;
  }
  .recovery-diff-row {
    display: grid;
    grid-template-columns: 34px 62px minmax(0, 1fr);
    column-gap: 8px;
    align-items: baseline;
    padding: 3px 14px 3px 10px;
    color: var(--novelist-text);
  }
  .recovery-diff-row.is-current {
    background: color-mix(in srgb, var(--recovery-current) 8%, transparent);
  }
  .recovery-diff-row.is-draft {
    background: color-mix(in srgb, var(--recovery-draft) 9%, transparent);
  }
  .recovery-diff-ln {
    text-align: right;
    color: var(--novelist-text-tertiary);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    user-select: none;
  }
  .recovery-diff-origin {
    display: flex;
    align-items: center;
    justify-content: flex-start;
  }
  .recovery-row-pill {
    display: inline-block;
    width: 100%;
    text-align: center;
    padding: 1px 4px;
    border-radius: 3px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1.35;
    user-select: none;
    white-space: nowrap;
  }
  .recovery-row-pill.is-current {
    background: color-mix(in srgb, var(--recovery-current) 14%, transparent);
    color: var(--recovery-current);
  }
  .recovery-row-pill.is-draft {
    background: color-mix(in srgb, var(--recovery-draft) 16%, transparent);
    color: var(--recovery-draft);
  }
  .recovery-diff-text {
    min-width: 0;
    font-family: var(--novelist-editor-font);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .recovery-span-current {
    background: color-mix(in srgb, var(--recovery-current) 22%, transparent);
    border-radius: 2px;
    padding: 0 1px;
    font-weight: 500;
  }
  .recovery-span-draft {
    background: color-mix(in srgb, var(--recovery-draft) 24%, transparent);
    border-radius: 2px;
    padding: 0 1px;
    font-weight: 500;
  }
  .typewriter-guide-line {
    position: absolute;
    top: 50%;
    left: 0;
    right: 0;
    border-top: 1px dashed color-mix(in srgb, var(--novelist-text-tertiary) 35%, transparent);
    pointer-events: none;
    z-index: 5;
  }
  .writing-aid-hud {
    position: absolute;
    top: 16px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 12;
    padding: 5px 14px;
    border-radius: 999px;
    background: var(--novelist-sheet-bg, var(--novelist-bg));
    border: 1px solid var(--novelist-accent);
    box-shadow: 0 2px 10px rgba(26, 25, 23, 0.08);
    color: var(--novelist-text);
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.01em;
    pointer-events: none;
    white-space: nowrap;
  }
  @media (pointer: coarse) {
    .split-chunks-button { min-height: var(--novelist-touch-target); min-width: var(--novelist-touch-target); }
    .recovery-banner-actions .novelist-btn {
      min-height: var(--novelist-touch-target);
      padding: 6px 12px;
      font-size: 13px;
    }
  }
</style>
