import type { FileEntry, ProjectConfig } from '$lib/ipc/commands';
import { commands } from '$lib/ipc/commands';
import { compareByMode, type SortMode } from '$lib/utils/file-sort';
import { settingsStore } from '$lib/stores/settings.svelte';
import { flushProjectSwitch } from '$lib/services/project-switch-coordinator';
import { pathBasename, pathDirname } from '$lib/utils/path';
import {
  loadProjectWorkspaceState,
  removeProjectWorkspacePath,
  resolveProjectWorkspacePath,
  retargetProjectWorkspaceState,
  saveProjectWorkspaceState,
  toProjectRelativePath,
  type PersistedFilePosition,
  type ProjectWorkspaceState,
} from '$lib/services/project-workspace-state';

const VALID_SORT_MODES: readonly SortMode[] = [
  'custom',
  'name-asc', 'name-desc',
  'numeric-asc', 'numeric-desc',
  'mtime-asc', 'mtime-desc',
  'ctime-asc', 'ctime-desc',
];

function coerceSortMode(value: string): SortMode {
  return (VALID_SORT_MODES as readonly string[]).includes(value)
    ? (value as SortMode)
    : 'numeric-asc';
}

export interface FileNode extends FileEntry {
  /** undefined = children never loaded; [] = loaded but empty. */
  children?: FileNode[];
  expanded: boolean;
  loading: boolean;
  /** UI-only: set during dragover on this folder so the component can highlight it. */
  dragOver?: boolean;
  /** UI-only: sibling reorder insertion indicator (`before` = top edge, `after` = bottom edge). */
  dropPosition?: 'before' | 'after' | null;
}

function toNode(entry: FileEntry): FileNode {
  return { ...entry, expanded: false, loading: false };
}

/** Walk the tree depth-first and return the first FileNode with the given path. */
function findNode(nodes: FileNode[], path: string): FileNode | undefined {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.children) {
      const hit = findNode(n.children, path);
      if (hit) return hit;
    }
  }
  return undefined;
}

class ProjectStore {
  dirPath = $state<string | null>(null);
  config = $state<ProjectConfig | null>(null);
  files = $state<FileNode[]>([]);
  isLoading = $state(false);
  singleFileMode = $state(false);
  generation = $state(0);
  workspaceState = $state<ProjectWorkspaceState>({
    version: 1,
    expandedPaths: [],
    lastOpenPath: null,
  });

  /** Reads from the unified settings store so project/global overlay is respected. */
  get sortMode(): SortMode {
    return coerceSortMode(settingsStore.effective.view.sort_mode);
  }

  get customOrder(): readonly string[] {
    return settingsStore.effective.custom_order ?? [];
  }

  readonly customOrderMap = $derived.by<ReadonlyMap<string, number>>(() => {
    const map = new Map<string, number>();
    const list = settingsStore.effective.custom_order ?? [];
    for (let i = 0; i < list.length; i++) {
      if (!map.has(list[i])) map.set(list[i], i);
    }
    return map;
  });

  nodeRelPath(path: string): string | undefined {
    if (!this.dirPath) return undefined;
    return toProjectRelativePath(this.dirPath, path) ?? undefined;
  }

  compareNodes = (a: FileNode, b: FileNode): number => {
    return compareByMode(
      { ...a, relPath: this.nodeRelPath(a.path) },
      { ...b, relPath: this.nodeRelPath(b.path) },
      this.sortMode,
      this.customOrderMap,
    );
  };

  private siblingsInSameGroup(nodePath: string): FileNode[] | null {
    if (!this.dirPath) return null;
    const parentPath = pathDirname(nodePath);
    if (!parentPath) return null;
    const container = parentPath === this.dirPath
      ? this.files
      : this.findFolder(parentPath)?.children;
    if (!container) return null;
    const target = container.find(n => n.path === nodePath);
    if (!target) return null;
    return container
      .filter(n => n.is_dir === target.is_dir)
      .sort(this.compareNodes);
  }

  canMoveSibling(nodePath: string, delta: -1 | 1): boolean {
    const siblings = this.siblingsInSameGroup(nodePath);
    if (!siblings || siblings.length < 2) return false;
    const idx = siblings.findIndex(n => n.path === nodePath);
    if (idx < 0) return false;
    const nextIdx = idx + delta;
    return nextIdx >= 0 && nextIdx < siblings.length;
  }

  async reorderSibling(
    sourcePath: string,
    targetPath: string,
    position: 'before' | 'after',
  ): Promise<boolean> {
    if (!this.dirPath || sourcePath === targetPath) return false;
    if (pathDirname(sourcePath) !== pathDirname(targetPath)) return false;
    const siblings = this.siblingsInSameGroup(sourcePath);
    if (!siblings || siblings.length < 2) return false;
    const srcIdx = siblings.findIndex(n => n.path === sourcePath);
    const dstIdx = siblings.findIndex(n => n.path === targetPath);
    if (srcIdx < 0 || dstIdx < 0) return false;

    const reordered = [...siblings];
    const [moved] = reordered.splice(srcIdx, 1);
    const insertBase = reordered.findIndex(n => n.path === targetPath);
    if (insertBase < 0) return false;
    const insertAt = position === 'before' ? insertBase : insertBase + 1;
    reordered.splice(insertAt, 0, moved);

    const siblingRels = reordered
      .map(n => this.nodeRelPath(n.path))
      .filter((r): r is string => !!r);
    if (siblingRels.length === 0) return false;

    const siblingSet = new Set(siblingRels);
    const existing = this.customOrder;
    const nextOrder: string[] = [];
    let inserted = false;
    for (const item of existing) {
      if (siblingSet.has(item)) {
        if (!inserted) {
          nextOrder.push(...siblingRels);
          inserted = true;
        }
      } else {
        nextOrder.push(item);
      }
    }
    if (!inserted) {
      nextOrder.push(...siblingRels);
    }
    await settingsStore.writeCustomOrder(nextOrder, true);
    return true;
  }

  async moveSiblingStep(nodePath: string, delta: -1 | 1): Promise<boolean> {
    const siblings = this.siblingsInSameGroup(nodePath);
    if (!siblings || siblings.length < 2) return false;
    const idx = siblings.findIndex(n => n.path === nodePath);
    const neighbor = siblings[idx + delta];
    if (!neighbor) return false;
    return this.reorderSibling(nodePath, neighbor.path, delta < 0 ? 'before' : 'after');
  }

  get showHiddenFiles(): boolean {
    return settingsStore.effective.view.show_hidden_files;
  }

  get wrapFileNames(): boolean {
    return settingsStore.effective.view.wrap_file_names;
  }

  get sidebarFontSize(): number {
    return settingsStore.effective.view.sidebar_font_size;
  }

  get isOpen() { return this.dirPath !== null || this.singleFileMode; }

  /** Persists to the current scope (project file if open, global otherwise). */
  setSortMode(mode: SortMode) {
    void settingsStore.writeView({ sort_mode: mode });
  }

  get name() {
    if (this.config) return this.config.project.name;
    if (this.dirPath) {
      return pathBasename(this.dirPath) || 'Untitled';
    }
    return 'No Project';
  }

  async enterSingleFileMode(): Promise<void> {
    const previousProjectDir = this.dirPath;
    await this.flushProjectSwitchProviders(previousProjectDir, null);
    this.singleFileMode = true;
    this.dirPath = null;
    this.config = null;
    this.files = [];
    this.workspaceState = { version: 1, expandedPaths: [], lastOpenPath: null };
  }

  async setProject(
    dirPath: string,
    config: ProjectConfig | null,
    files: FileEntry[],
    generation?: number,
    providersPrepared = false,
  ): Promise<boolean> {
    const nextGeneration = generation ?? this.generation + 1;
    if (nextGeneration <= this.generation) return false;
    const previousProjectDir = this.dirPath;
    if (previousProjectDir !== dirPath && !providersPrepared) {
      await this.flushProjectSwitchProviders(previousProjectDir, dirPath);
    }
    if (nextGeneration <= this.generation) return false;
    this.dirPath = dirPath;
    this.generation = nextGeneration;
    this.config = config;
    this.files = files.map(toNode);
    this.workspaceState = loadProjectWorkspaceState(dirPath);
    this.isLoading = false;
    this.singleFileMode = false;
    await this.restoreExpandedFolders(nextGeneration);
    return this.generation === nextGeneration && this.dirPath === dirPath;
  }

  async prepareProjectSwitch(nextProjectDir: string | null): Promise<void> {
    const previousProjectDir = this.dirPath;
    if (previousProjectDir !== nextProjectDir || this.singleFileMode) {
      await this.flushProjectSwitchProviders(previousProjectDir, nextProjectDir);
    }
  }

  private async flushProjectSwitchProviders(
    previousProjectDir: string | null,
    nextProjectDir: string | null,
  ): Promise<void> {
    await flushProjectSwitch(previousProjectDir, nextProjectDir);
  }

  /** Replace the project-root children. Used by legacy callers; preserves expansion state of still-present folders. */
  updateFiles(files: FileEntry[]) {
    const prev = new Map(this.files.map(n => [n.path, n]));
    this.files = files.map(e => {
      const existing = prev.get(e.path);
      if (existing && existing.is_dir && e.is_dir) {
        return { ...e, children: existing.children, expanded: existing.expanded, loading: false };
      }
      return toNode(e);
    });
  }

  async close(): Promise<void> {
    const previousProjectDir = this.dirPath;
    const wasSingleFileMode = this.singleFileMode;
    if (previousProjectDir !== null || wasSingleFileMode) {
      await this.flushProjectSwitchProviders(previousProjectDir, null);
    }
    this.dirPath = null;
    this.config = null;
    this.files = [];
    this.workspaceState = { version: 1, expandedPaths: [], lastOpenPath: null };
    this.singleFileMode = false;
    // Drop back to global-only settings.
    void settingsStore.load(null);
  }

  /** Find a folder node anywhere in the tree. */
  findFolder(path: string): FileNode | undefined {
    const n = findNode(this.files, path);
    return n && n.is_dir ? n : undefined;
  }

  /** Expand a folder, loading its children the first time. */
  async expandFolder(path: string, persist = true): Promise<void> {
    const node = this.findFolder(path);
    if (!node) return;
    if (node.children === undefined) {
      node.loading = true;
      const result = await commands.listDirectory(path, this.showHiddenFiles);
      if (result.status === 'ok') {
        node.children = result.data.map(toNode);
      } else {
        node.children = [];
      }
      node.loading = false;
    }
    node.expanded = true;
    if (persist) this.rememberExpandedFolder(path);
  }

  collapseFolder(path: string): void {
    const node = this.findFolder(path);
    if (!node) return;
    node.expanded = false;
    this.forgetExpandedTree(path);
  }

  /**
   * Expand a folder and every descendant folder, lazily loading children as
   * needed. Width-first traversal so the UI grows top-down. The provided
   * `path` is treated as the subtree root: pass `dirPath` to expand the whole
   * project, or any folder path to expand only that branch.
   */
  async expandFolderRecursive(path: string): Promise<void> {
    const roots = path === this.dirPath ? this.files : [this.findFolder(path)].filter(Boolean) as FileNode[];
    const queue: FileNode[] = [];
    for (const r of roots) if (r.is_dir) queue.push(r);

    while (queue.length > 0) {
      const node = queue.shift()!;
      if (node.children === undefined) {
        await this.expandFolder(node.path);
      } else {
        node.expanded = true;
        this.rememberExpandedFolder(node.path);
      }
      if (node.children) {
        for (const child of node.children) if (child.is_dir) queue.push(child);
      }
    }
  }

  /**
   * Collapse a folder and every already-loaded descendant. Does not unload
   * children — re-expansion is instant.
   */
  collapseFolderRecursive(path: string): void {
    const roots = path === this.dirPath ? this.files : [this.findFolder(path)].filter(Boolean) as FileNode[];
    const stack: FileNode[] = [];
    for (const r of roots) if (r.is_dir) stack.push(r);

    while (stack.length > 0) {
      const node = stack.pop()!;
      node.expanded = false;
      if (node.children) {
        for (const child of node.children) if (child.is_dir) stack.push(child);
      }
    }
    this.forgetExpandedTree(path);
  }

  get lastOpenFilePath(): string | null {
    if (!this.dirPath || !this.workspaceState.lastOpenPath) return null;
    return resolveProjectWorkspacePath(this.dirPath, this.workspaceState.lastOpenPath);
  }

  rememberLastOpenFile(path: string | null): void {
    if (!this.dirPath) return;
    const relative = path ? toProjectRelativePath(this.dirPath, path) : null;
    if (path && !relative) return;
    if (this.workspaceState.lastOpenPath === relative) return;
    this.workspaceState = saveProjectWorkspaceState(this.dirPath, {
      ...this.workspaceState,
      lastOpenPath: relative,
    });
  }

  getFilePosition(path: string): PersistedFilePosition | null {
    if (!this.dirPath) return null;
    const relative = toProjectRelativePath(this.dirPath, path);
    if (!relative) return null;
    return this.workspaceState.filePositions?.[relative] ?? null;
  }

  rememberFilePosition(path: string, pos: PersistedFilePosition): void {
    if (!this.dirPath) return;
    const relative = toProjectRelativePath(this.dirPath, path);
    if (!relative) return;
    const nextPos: PersistedFilePosition = {
      anchor: Math.max(0, Math.floor(pos.anchor)),
      head: Math.max(0, Math.floor(pos.head)),
      topPos: Math.max(0, Math.floor(pos.topPos)),
      scrollTop: Math.max(0, Math.floor(pos.scrollTop)),
    };
    const prev = this.workspaceState.filePositions?.[relative];
    if (
      prev &&
      prev.anchor === nextPos.anchor &&
      prev.head === nextPos.head &&
      prev.topPos === nextPos.topPos &&
      prev.scrollTop === nextPos.scrollTop
    ) {
      return;
    }
    const nextMap = { ...(this.workspaceState.filePositions ?? {}) };
    delete nextMap[relative];
    nextMap[relative] = nextPos;
    this.workspaceState = saveProjectWorkspaceState(this.dirPath, {
      ...this.workspaceState,
      filePositions: nextMap,
    });
  }

  retargetWorkspacePath(oldPath: string, newPath: string): void {
    if (!this.dirPath) return;
    this.workspaceState = retargetProjectWorkspaceState(
      this.dirPath,
      this.workspaceState,
      oldPath,
      newPath,
    );
  }

  removeWorkspacePath(path: string): void {
    if (!this.dirPath) return;
    this.workspaceState = removeProjectWorkspacePath(
      this.dirPath,
      this.workspaceState,
      path,
    );
  }

  private rememberExpandedFolder(path: string): void {
    if (!this.dirPath) return;
    const relative = toProjectRelativePath(this.dirPath, path);
    if (!relative || this.workspaceState.expandedPaths.includes(relative)) return;
    this.workspaceState = saveProjectWorkspaceState(this.dirPath, {
      ...this.workspaceState,
      expandedPaths: [...this.workspaceState.expandedPaths, relative],
    });
  }

  private forgetExpandedTree(path: string): void {
    if (!this.dirPath) return;
    if (path === this.dirPath) {
      if (this.workspaceState.expandedPaths.length === 0) return;
      this.workspaceState = saveProjectWorkspaceState(this.dirPath, {
        ...this.workspaceState,
        expandedPaths: [],
      });
      return;
    }
    const relative = toProjectRelativePath(this.dirPath, path);
    if (!relative) return;
    const expandedPaths = this.workspaceState.expandedPaths.filter(candidate =>
      candidate !== relative && !candidate.startsWith(`${relative}/`)
    );
    if (expandedPaths.length === this.workspaceState.expandedPaths.length) return;
    this.workspaceState = saveProjectWorkspaceState(this.dirPath, {
      ...this.workspaceState,
      expandedPaths,
    });
  }

  private async restoreExpandedFolders(generation: number): Promise<void> {
    if (!this.dirPath || this.workspaceState.expandedPaths.length === 0) return;
    const projectDir = this.dirPath;
    const stale = new Set<string>();
    const paths = [...this.workspaceState.expandedPaths].sort((left, right) =>
      left.split('/').length - right.split('/').length || left.localeCompare(right)
    );
    for (const relative of paths) {
      if (this.generation !== generation || this.dirPath !== projectDir) return;
      const path = resolveProjectWorkspacePath(projectDir, relative);
      if (!path) {
        stale.add(relative);
        continue;
      }
      if (!this.findFolder(path)) {
        stale.add(relative);
        continue;
      }
      await this.expandFolder(path, false);
    }
    if (stale.size > 0 && this.generation === generation && this.dirPath === projectDir) {
      this.workspaceState = saveProjectWorkspaceState(projectDir, {
        ...this.workspaceState,
        expandedPaths: this.workspaceState.expandedPaths.filter(path => !stale.has(path)),
      });
    }
  }

  /** Re-fetch children for a previously-loaded folder (used by file watcher + post-move). */
  async refreshFolder(path: string): Promise<void> {
    // A project switch while `listDirectory` is in flight must not paste the
    // old project's listing into the new project's sidebar.
    const generation = this.generation;
    const projectDir = this.dirPath;
    // Project root is represented by `this.files` (no wrapper node).
    if (path === projectDir) {
      const result = await commands.listDirectory(path, this.showHiddenFiles);
      if (result.status === 'ok' && this.isSameProject(generation, projectDir)) this.updateFiles(result.data);
      return;
    }
    const node = this.findFolder(path);
    if (!node || node.children === undefined) return; // not loaded -> nothing to refresh
    const result = await commands.listDirectory(path, this.showHiddenFiles);
    if (result.status !== 'ok' || !this.isSameProject(generation, projectDir)) return;
    const prev = new Map(node.children.map(n => [n.path, n]));
    node.children = result.data.map(e => {
      const existing = prev.get(e.path);
      if (existing && existing.is_dir && e.is_dir) {
        return { ...e, children: existing.children, expanded: existing.expanded, loading: false };
      }
      return toNode(e);
    });
  }

  /** Re-fetch the root plus all folders whose children have already been loaded. */
  async refreshLoadedFolders(): Promise<void> {
    const projectDir = this.dirPath;
    if (!projectDir) return;
    const generation = this.generation;
    await settingsStore.refreshGlobalDefaults?.().catch(() => {});
    if (!this.isSameProject(generation, projectDir)) return;
    const paths = new Set<string>();
    function walk(nodes: FileNode[]) {
      for (const n of nodes) {
        if (!n.is_dir) continue;
        if (n.children !== undefined) {
          paths.add(n.path);
          walk(n.children);
        }
      }
    }
    walk(this.files);
    for (const path of [...paths, projectDir]) {
      if (!this.isSameProject(generation, projectDir)) return;
      await this.refreshFolder(path);
    }
  }

  private isSameProject(generation: number, projectDir: string | null): boolean {
    return this.generation === generation && this.dirPath === projectDir;
  }
}

export const projectStore = new ProjectStore();
