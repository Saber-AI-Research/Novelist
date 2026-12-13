import { reportSaveFailure, tabsStore } from '$lib/stores/tabs.svelte';
import { createStructuredTabSaver, type StructuredTabSaver } from './structured-file';

/** Structured-file autosave bound to the real tab store and file IPC. */
export function createTabsStructuredSaver(): StructuredTabSaver {
  return createStructuredTabSaver({
    getTab: (tabId) => tabsStore.allTabs.find((tab) => tab.id === tabId),
    // saveTab writes the tab's current text and marks it clean only while
    // that text is unchanged, so the dirty flag always matches the disk.
    async save(tabId) {
      const result = await tabsStore.saveTab(tabId, { autoRename: false });
      if (result.status === 'error') reportSaveFailure(tabsStore.findTab(tabId)?.fileName ?? '', result.error);
    },
  });
}
