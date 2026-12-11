import { commands } from '$lib/ipc/commands';
import { convertFileSrc } from '@tauri-apps/api/core';

export interface UIExtension {
  pluginId: string;
  type: 'panel' | 'file-handler';
  label: string;
  /** Empty string for built-in panels; asset:// URL for iframe-loaded plugins. */
  entryUrl: string;
  width?: number;
  fileExtensions?: string[];
  /** False for formats that can only be created through a dedicated importer. */
  creatable?: boolean;
  /** Enable/disable changes become active after an app relaunch. */
  requiresAppReload?: boolean;
  /** Permissions granted to this plugin by the host. */
  permissions?: string[];
  /**
   * True for first-party extensions: native panels, and iframe plugins whose
   * folder ships in the app's bundled resources (computed by the host, never
   * taken from the manifest). Privileged host features gate on this flag.
   */
  builtin?: boolean;
}

/**
 * Mirrors `services::plugin_host::permissions::has_permission`: `write`
 * implies `read`.
 */
export function hasPluginPermission(
  permissions: readonly string[] | undefined,
  required: string,
): boolean {
  return permissions?.some(
    (permission) => permission === required || (permission === 'write' && required === 'read'),
  ) ?? false;
}

/**
 * First-party panels that are always present, rendered as native Svelte
 * components by `app/App.svelte` (no iframe). Hardcoded routing in App.svelte
 * intercepts their pluginId and chooses the matching native shim.
 */
const BUILTIN_PANELS: UIExtension[] = [
  {
    pluginId: 'ai-talk',
    type: 'panel',
    label: 'AI Talk',
    entryUrl: '',
    builtin: true,
  },
];

class ExtensionStore {
  panels = $state<UIExtension[]>([...BUILTIN_PANELS]);
  fileHandlers = $state<UIExtension[]>([]);
  activePanelId = $state<string | null>(null);
  pendingReloadPluginIds = $state<string[]>([]);

  get appReloadRequired(): boolean {
    return this.pendingReloadPluginIds.length > 0;
  }

  async loadFromPlugins() {
    try {
      const result = await commands.listPlugins();
      if (result.status === 'error') {
        // Built-ins still available even if disk discovery fails.
        this.panels = [...BUILTIN_PANELS];
        this.fileHandlers = [];
        return;
      }
      const fromDisk: UIExtension[] = [];
      const fileHandlers: UIExtension[] = [];

      for (const plugin of result.data) {
        if (!plugin.enabled || !plugin.ui) continue;
        // Skip if a built-in already owns this id (avoid double-listing).
        if (BUILTIN_PANELS.some((p) => p.pluginId === plugin.id)) continue;

        const basePath = `${await this.getPluginsDir()}/${plugin.id}`;
        const entryUrl = convertFileSrc(`${basePath}/${plugin.ui.entry}`);

        const ext: UIExtension = {
          pluginId: plugin.id,
          type: plugin.ui.type as 'panel' | 'file-handler',
          label: plugin.ui.label ?? plugin.name,
          entryUrl,
          width: plugin.ui.width ?? undefined,
          fileExtensions: plugin.ui.file_extensions ?? undefined,
          creatable: plugin.ui.creatable ?? true,
          requiresAppReload: plugin.ui.requires_app_reload,
          permissions: plugin.permissions,
          builtin: plugin.builtin,
        };

        if (ext.type === 'panel') {
          fromDisk.push(ext);
        } else if (ext.type === 'file-handler') {
          fileHandlers.push(ext);
        }
      }

      this.panels = [...BUILTIN_PANELS, ...fromDisk];
      this.fileHandlers = fileHandlers;
    } catch (e) {
      console.warn('Failed to load UI extensions:', e);
      this.panels = [...BUILTIN_PANELS];
      this.fileHandlers = [];
    }
  }

  private async getPluginsDir(): Promise<string> {
    const result = await commands.getPluginsDir();
    if (result.status === 'ok') return result.data;
    const { homeDir } = await import('@tauri-apps/api/path');
    const home = await homeDir();
    const sep = home.endsWith('/') ? '' : '/';
    return `${home}${sep}.novelist/plugins`;
  }

  togglePanel(pluginId: string) {
    this.activePanelId = this.activePanelId === pluginId ? null : pluginId;
  }

  /** Set the active panel to a specific id (vs. the toggle behavior). */
  openPanel(pluginId: string) {
    this.activePanelId = pluginId;
  }

  /** Clear the active extension panel without altering built-in right panels. */
  closePanel() {
    this.activePanelId = null;
  }

  recordPluginEnabledChange(pluginId: string, enabled: boolean) {
    const runtimeEnabled = [...this.panels, ...this.fileHandlers]
      .some((extension) => extension.pluginId === pluginId);
    const pending = new Set(this.pendingReloadPluginIds);
    if (enabled === runtimeEnabled) {
      pending.delete(pluginId);
    } else {
      pending.add(pluginId);
    }
    this.pendingReloadPluginIds = [...pending];
  }

  getFileHandler(fileName: string): UIExtension | null {
    if (!fileName) return null;
    const lower = fileName.toLowerCase();
    return this.fileHandlers.find((h) =>
      h.fileExtensions?.some((ext) => lower.endsWith(ext)),
    ) ?? null;
  }
}

export const extensionStore = new ExtensionStore();
