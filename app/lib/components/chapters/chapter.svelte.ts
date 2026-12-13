import { onDestroy, untrack } from 'svelte';
import { t } from '$lib/i18n';
import { openProjectChapter } from '$lib/services/chapters';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore, type TabState } from '$lib/stores/tabs.svelte';
import { createStructuredTabSaver } from '../structured-file';

/**
 * One instance per mounted chapter. EditorPane remounts on tab change, rename
 * or disk reload. Ordinary edits are mirrored immediately, before autosave,
 * so switching panes and Save All always see the same document.
 */
export function createChapter(
  paneId: string,
  tab: TabState,
  load: (content: string, siblingEdit: boolean) => void,
) {
  const { id, filePath, version } = tab;
  const generation = projectStore.generation;
  const lifetime = new AbortController();
  let endComposition: (() => void) | undefined;
  let displayed: string | undefined;
  let saving = $state(false);
  let edited = $state(false);
  let saveError = $state('');

  function current() {
    return !lifetime.signal.aborted && projectStore.generation === generation
      && tabsStore.getPaneActiveTab(paneId)?.id === id
      && tab.version === version && tab.filePath === filePath;
  }

  $effect.pre(() => {
    const content = tab.content;
    if (content === displayed) return;
    const siblingEdit = displayed !== undefined;
    displayed = content;
    saveError = '';
    untrack(() => load(content, siblingEdit));
  });

  const saver = createStructuredTabSaver({
    getTab(tabId) {
      const owner = tabsStore.findTab(tabId);
      return owner === tab && owner.version === version && projectStore.generation === generation
        ? owner : undefined;
    },
    async save(tabId) {
      const content = tab.content;
      saving = true;
      try {
        const result = await tabsStore.saveTab(tabId, { autoRename: false });
        if (content !== tab.content) return;
        saveError = result.status === 'error' ? result.error
          : result.status === 'conflict' ? t('conflict.saveBlocked') : '';
      } catch (error) {
        if (content === tab.content) saveError = String(error);
      } finally {
        saving = false;
      }
    },
  });
  onDestroy(() => {
    lifetime.abort();
    endComposition?.();
    void saver.flush();
  });

  return {
    signal: lifetime.signal,
    current,
    startComposition(input: HTMLTextAreaElement) {
      endComposition = tabsStore.beginChapterComposition(id, input);
    },
    finishComposition() {
      endComposition?.();
      endComposition = undefined;
    },
    get saveError() { return saveError; },
    get saveState() {
      if (!tab.isDirty) return edited ? 'saved' : 'idle';
      if (saveError) return 'error';
      return saving ? 'saving' : 'dirty';
    },
    edit(content: string) {
      if (!current() || content === tab.content) return;
      displayed = content;
      edited = true;
      saveError = '';
      for (const sibling of tabsStore.findAllByPath(filePath)) {
        tabsStore.updateContent(sibling.id, content);
      }
      saver.schedule(id);
    },
    async open(relativePath: string | null) {
      if (!relativePath || !current()) return;
      if (tab.isDirty) saver.schedule(id);
      await saver.flush();
      if (current() && !tab.isDirty) await openProjectChapter(relativePath, paneId);
    },
  };
}
