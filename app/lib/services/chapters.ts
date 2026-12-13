import { commands } from '$lib/ipc/commands';
import { projectStore } from '$lib/stores/project.svelte';
import { tabsStore } from '$lib/stores/tabs.svelte';
import { pathJoin, pathStartsWithChild } from '$lib/utils/path';

export function normalizeSafeProjectRelativePath(value: string): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const relative = value.replace(/\\/g, '/');
  if (!relative || relative.startsWith('/') || /^[A-Za-z]:/.test(relative)
    || relative.split('/').some(part => !part || part === '..' || part === '.')) return null;
  return relative;
}

/** Chapter links come from the book. Keep navigation in the initiating pane and project. */
export async function openProjectChapter(relativePath: string, paneId = tabsStore.activePaneId) {
  const root = projectStore.dirPath;
  const generation = projectStore.generation;
  const from = tabsStore.getPaneActiveTab(paneId);
  const sourcePath = from?.filePath;
  const sourceVersion = from?.version;
  const path = normalizeSafeProjectRelativePath(relativePath);
  if (!root || !path || !/\.(litstudy|novtrans)$/i.test(path)) return;
  const target = pathJoin(root, path);
  if (!pathStartsWithChild(target, root)) return;
  const result = await commands.readFile(target);
  if (projectStore.generation !== generation || projectStore.dirPath !== root
    || tabsStore.getPaneActiveTab(paneId) !== from
    || from?.filePath !== sourcePath || from?.version !== sourceVersion) return;
  if (result.status === 'error') {
    window.dispatchEvent(new CustomEvent('novelist-operation-error', { detail: { message: result.error } }));
    return;
  }
  tabsStore.openTabInPane(paneId, target, result.data);
  await commands.registerOpenFile(target);
}
