import { describe, it, expect, beforeEach } from 'vitest';
import { tabsStore } from '$lib/stores/tabs.svelte';

describe('tabsStore.updatePath', () => {
  beforeEach(() => {
    localStorage.clear();
    tabsStore.closeAll();
  });

  it('updates filePath and derives fileName on a single tab for POSIX and Windows paths', () => {
    for (const [from, to] of [
      ['/proj/Untitled 1.md', '/proj/开篇.md'],
      ['C:\\proj\\Untitled 1.md', 'C:\\proj\\开篇.md'],
    ]) {
      tabsStore.closeAll();
      tabsStore.openTab(from, '');
      const id = tabsStore.activeTabId!;
      tabsStore.updatePath(from, to);
      const tab = tabsStore.tabs.find(t => t.id === id);
      expect.soft(tab?.filePath, to).toBe(to);
      expect.soft(tab?.fileName, to).toBe('开篇.md');
    }
  });

  it('updates ALL panes when same file open in split view', () => {
    tabsStore.openTab('/proj/foo.md', '');
    tabsStore.toggleSplit();
    tabsStore.openTabInPane('pane-2', '/proj/foo.md', '');
    tabsStore.updatePath('/proj/foo.md', '/proj/bar.md');
    const all = tabsStore.findAllByPath('/proj/bar.md');
    expect(all.length).toBe(2);
    const stillOld = tabsStore.findAllByPath('/proj/foo.md');
    expect(stillOld.length).toBe(0);
  });

  it('no-op when no matching tab', () => {
    tabsStore.openTab('/proj/a.md', '');
    expect(() => tabsStore.updatePath('/proj/missing.md', '/proj/x.md')).not.toThrow();
  });
});
