<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { syncCurrentProject, resolveProjectSyncConflict } from '$lib/services/project-sync';
  import { projectSync } from '$lib/stores/project-sync.svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { builtinThemes, loadCustomThemes, addCustomTheme, removeCustomTheme } from '$lib/themes';
  import { commands, type ConflictResolution, type SyncConfigMasked } from '$lib/ipc/commands';
  import { nonConflictErrors } from '$lib/services/cloud-sync-status';
  import { aiTalkSettings } from '$lib/components/ai-talk/settings.svelte';
  import { decodeConfigTransfer, encodeConfigTransfer, isTransferSyncConfig } from '$lib/services/config-transfer';
  import { DEFAULT_WEBDAV_DIRECTORY, normalizeWebdavDirectory, webdavDirectoryUrl } from '$lib/services/webdav-directory';
  import { shortcutsStore, editorCommandIds, formatShortcut, buildShortcutString, matchesShortcutQuery } from '$lib/stores/shortcuts.svelte';
  import { projectStore, type FileNode } from '$lib/stores/project.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { open as openDialog } from '@tauri-apps/plugin-dialog';
  import { platform } from '$lib/stores/platform.svelte';
  import { agentBridgeStore } from '$lib/stores/agent-bridge.svelte';
  import { pickAndStageFile, pickBrowserFile } from '$lib/services/mobile-files';
  import { convertTyporaTheme } from '$lib/utils/typora-theme';
  import { t, i18n } from '$lib/i18n';
  import type { Locale } from '$lib/i18n';
  import { newFileSettings } from '$lib/stores/new-file-settings.svelte';
  import { parseTemplate, inferNextName } from '$lib/utils/placeholder';
  import { makeTemplateContext, resolveBody } from '$lib/utils/template-tokens';
  import SettingsImageHostsPanel from './SettingsImageHostsPanel.svelte';
  import SettingsPublishPanel from './SettingsPublishPanel.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import SyncConflicts from './SyncConflicts.svelte';
  import CloudAccountPanel from '$lib/components/CloudAccountPanel.svelte';
  import AccountPanel from '$lib/components/AccountPanel.svelte';
  import MacroHint from './MacroHint.svelte';
  import PortableModeBanner from '$lib/components/PortableModeBanner.svelte';
  import { isImeComposing } from '$lib/utils/ime';
  import { focusTrap } from './focus-trap';
  import {
    SETTINGS_SEARCH_INDEX,
    filterSettingsIndex,
    groupBySection,
    type SearchableSetting,
  } from '$lib/utils/settings-search';

  interface Props {
    onClose: () => void;
    /** Opens a project the cloud panel downloaded into the library. */
    onOpenProject?: (path: string) => void;
  }

  let { onClose, onOpenProject }: Props = $props();

  const CORE_SECTIONS = [
    { id: 'editor', labelKey: 'settings.editor' },
    { id: 'theme', labelKey: 'settings.theme' },
    { id: 'shortcuts', labelKey: 'settings.shortcuts' },
    { id: 'templates', labelKey: 'settings.templates' },
    { id: 'plugins', labelKey: 'settings.plugins' },
    { id: 'image-hosts', labelKey: 'settings.imageHosts' },
    { id: 'publish', labelKey: 'settings.publish' },
    { id: 'sync', labelKey: 'settings.sync' },
  ] as const;

  // `uiStore.openSettings(section)` may ask for a section; the $effect below
  // consumes the request (also when Settings is already open).
  const requestedSection = uiStore.settingsInitialSection;
  let activeSection = $state<string>(requestedSection ?? 'editor');
  /** Phone layout shows either the section list or one section page. */
  let phoneSectionOpen = $state(requestedSection !== null);
  let phoneLayout = $derived(platform.layout === 'phone');
  // Narrowing the window (Split View, Stage Manager) keeps the section being
  // read instead of dropping back to the section list.
  let wasPhoneLayout = untrack(() => phoneLayout);
  $effect.pre(() => {
    if (phoneLayout && !wasPhoneLayout) phoneSectionOpen = true;
    wasPhoneLayout = phoneLayout;
  });
  let dialogEl = $state<HTMLDivElement | null>(null);
  let phoneBackButton = $state<HTMLButtonElement | null>(null);

  function sectionLabel(id: string): string {
    const core = CORE_SECTIONS.find((s) => s.id === id);
    if (core) return t(core.labelKey);
    if (id.startsWith('plugin:')) {
      const pluginId = id.slice('plugin:'.length);
      const entry = pluginSettings.get(pluginId);
      return entry?.labelKey ? t(entry.labelKey) : (entry?.label ?? pluginId);
    }
    return t('settings.dialogLabel');
  }

  function openSection(id: string) {
    activeSection = id;
    const leavingPhoneList = phoneLayout && !phoneSectionOpen;
    phoneSectionOpen = true;
    // The tapped list row unmounts; keep focus inside the sheet.
    if (leavingPhoneList) void tick().then(() => phoneBackButton?.focus());
  }

  async function showPhoneSectionList() {
    phoneSectionOpen = false;
    await tick();
    dialogEl
      ?.querySelector<HTMLElement>(`[data-testid="settings-section-${CSS.escape(activeSection)}"]`)
      ?.focus();
  }

  $effect(() => {
    const section = uiStore.settingsInitialSection;
    if (section === null) return;
    untrack(() => {
      searchQuery = '';
      openSection(section);
    });
    uiStore.settingsInitialSection = null;
  });

  // On-screen keyboard: the sheet shrinks to the visible viewport, so bring
  // the focused field back into view inside the scrolled content.
  $effect(() => {
    if (!platform.isMobile || !platform.keyboardOpen) return;
    void platform.viewportHeight;
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || !dialogEl?.contains(el)) return;
    if (!el.matches('input, textarea, select, [contenteditable="true"]')) return;
    requestAnimationFrame(() => el.scrollIntoView({ block: 'nearest' }));
  });

  let pluginSettingsComponents = $state<Record<string, import('svelte').Component>>({});
  let newFileShortcutLabel = $derived(formatShortcut(shortcutsStore.get('new-file')));
  let paletteShortcutExample = $derived(formatShortcut(shortcutsStore.get('command-palette')));
  let boldShortcutExample = $derived(formatShortcut(shortcutsStore.get('editor-bold')));

  // --- Settings search (v0.2.4) ---
  let searchQuery = $state('');
  // Plugin-defined settings panels expose their own labels, so include them
  // in the search index dynamically. Non-localized for now (plugin labels are
  // raw strings already chosen by the plugin author).
  let dynamicIndex = $derived.by<SearchableSetting[]>(() => {
    const pluginEntries: SearchableSetting[] = pluginSettings.list().map(entry => {
      const sectionId = `plugin:${entry.pluginId}`;
      const label = entry.labelKey ? t(entry.labelKey) : (entry.label ?? entry.pluginId);
      return {
        id: sectionId,
        sectionId,
        sectionLabelKey: 'settings.plugins.section.pluginSettings',
        labelKey: '__plugin__',
        keywords: [label, entry.pluginId],
      };
    });
    return [...SETTINGS_SEARCH_INDEX, ...pluginEntries];
  });
  let searchResults = $derived.by<SearchableSetting[]>(() =>
    filterSettingsIndex(dynamicIndex, searchQuery, (k) =>
      // The synthetic plugin label key is replaced by its first keyword
      // (the plugin label) for matching purposes.
      k === '__plugin__' ? '' : t(k),
    ),
  );
  let groupedResults = $derived.by(() => groupBySection(searchResults));

  function jumpToResult(item: SearchableSetting) {
    openSection(item.sectionId);
    searchQuery = '';
    if (item.anchor) {
      // Wait one frame so the {#if activeSection === ...} block has rendered.
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-testid="${item.anchor}"]`);
        if (el && 'scrollIntoView' in el) {
          (el as HTMLElement).scrollIntoView({ block: 'center', behavior: 'smooth' });
          (el as HTMLElement).classList.add('settings-search-flash');
          setTimeout(() => (el as HTMLElement).classList.remove('settings-search-flash'), 1400);
        }
      });
    }
  }

  async function ensurePluginSettingsLoaded(pluginId: string) {
    if (pluginSettingsComponents[pluginId]) return;
    const entry = pluginSettings.get(pluginId);
    if (!entry) return;
    try {
      const mod = await entry.load();
      pluginSettingsComponents = { ...pluginSettingsComponents, [pluginId]: mod.default };
    } catch (e) {
      console.error(`[settings] failed to load ${pluginId} settings:`, e);
    }
  }

  $effect(() => {
    if (activeSection.startsWith('plugin:')) {
      const id = activeSection.slice('plugin:'.length);
      void ensurePluginSettingsLoaded(id);
    }
  });

  // Editor settings
  const fontOptions = [
    { label: 'LXGW WenKai', value: '"LXGW WenKai", "Noto Serif SC", Georgia, serif' },
    { label: 'Noto Serif SC', value: '"Noto Serif SC", Georgia, serif' },
    { label: 'System Serif', value: 'Georgia, "Times New Roman", serif' },
    { label: 'System Sans', value: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif' },
    { label: 'Source Han Serif', value: '"Source Han Serif SC", "Noto Serif SC", Georgia, serif' },
    { label: 'PingFang SC', value: '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif' },
  ];
  const fontSizeOptions = [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26];
  const lineHeightOptions = [1.4, 1.5, 1.6, 1.8, 2.0, 2.2];
  const sidebarFontSizeMin = 12;
  const sidebarFontSizeMax = 18;

  let settings = $derived(uiStore.editorSettings);

  /** Retention inputs are `onchange` (not `oninput`) so a half-typed number
   *  like "1" on the way to "100" never rewrites settings and prunes snapshots. */
  function setSnapshotMaxCount(value: number) {
    if (!Number.isFinite(value) || value < 1 || value > 10000) return;
    void settingsStore.writeSnapshot({ max_count: Math.round(value) });
  }

  function setSnapshotMinInterval(value: number) {
    if (!Number.isFinite(value) || value < 0 || value > 10080) return;
    void settingsStore.writeSnapshot({ min_interval_minutes: Math.round(value) });
  }

  function setEditorMaxWidth(value: number) {
    const next = Math.max(480, Math.min(9999, Math.round(value)));
    uiStore.updateEditorSettings({ maxWidth: next });
  }

  function setSidebarFontSize(value: number) {
    const next = Math.max(sidebarFontSizeMin, Math.min(sidebarFontSizeMax, Math.round(value)));
    void settingsStore.writeView({ sidebar_font_size: next });
  }

  // Theme options: system + builtins + custom (imported)
  let customThemes = $state(loadCustomThemes());
  let themeOptions = $derived([
    { id: 'system', name: 'System (Auto)', dark: false },
    ...builtinThemes,
    ...customThemes,
  ]);

  function reportOperationError(e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    window.dispatchEvent(new CustomEvent('novelist-operation-error', { detail: { message } }));
  }

  async function importTyporaTheme() {
    let css: string;
    let fileName: string;
    if (platform.isMobile) {
      // Mobile pickers hand out content:// / security-scoped URLs the backend
      // cannot read, so the CSS is read in the WebView instead.
      const file = await pickBrowserFile('.css,text/css');
      if (!file) return;
      try {
        css = await file.text();
      } catch (e) {
        reportOperationError(e);
        return;
      }
      fileName = file.name.replace(/\.css$/i, '') || 'Imported';
    } else {
      const selected = await openDialog({
        filters: [{ name: 'CSS Theme', extensions: ['css'] }],
        multiple: false,
      });
      if (!selected) return;
      const filePath = selected as string;
      const result = await commands.readFile(filePath);
      if (result.status !== 'ok') return;
      css = result.data;
      // Derive name from filename
      fileName = filePath.split('/').pop()?.replace(/\.css$/i, '') || 'Imported';
    }
    const theme = convertTyporaTheme(css, fileName);
    addCustomTheme(theme);
    customThemes = loadCustomThemes();
    uiStore.setTheme(theme.id);
  }

  function deleteCustomTheme(id: string) {
    removeCustomTheme(id);
    customThemes = loadCustomThemes();
    // If the deleted theme was active, switch to system
    if (uiStore.themeId === id) uiStore.setTheme('system');
  }

  // Templates
  import type { TemplateInfo } from '$lib/ipc/commands';
  let userTemplates = $state<TemplateInfo[]>([]);
  let templatesLoaded = $state(false);
  let savingTemplate = $state(false);
  let saveTemplateName = $state('');
  let templateError = $state('');

  async function loadUserTemplates() {
    const result = await commands.listTemplates();
    if (result.status === 'ok') {
      userTemplates = result.data.filter(t => !t.builtin);
    }
    templatesLoaded = true;
  }

  async function handleDeleteTemplate(id: string) {
    await commands.deleteTemplate(id);
    await loadUserTemplates();
  }

  async function handleSaveAsTemplate() {
    if (!projectStore.dirPath || !saveTemplateName.trim()) return;
    savingTemplate = true;
    templateError = '';
    const result = await commands.saveProjectAsTemplate(projectStore.dirPath, saveTemplateName.trim());
    if (result.status === 'ok') {
      saveTemplateName = '';
      await loadUserTemplates();
    } else {
      templateError = result.error;
    }
    savingTemplate = false;
  }

  async function handleImportTemplateZip() {
    let zipPath: string;
    if (platform.isMobile) {
      try {
        const staged = await pickAndStageFile('.zip,application/zip');
        if (!staged) return;
        zipPath = staged.path;
      } catch (e) {
        templateError = e instanceof Error ? e.message : String(e);
        return;
      }
    } else {
      const selected = await openDialog({
        filters: [{ name: 'Zip Archive', extensions: ['zip'] }],
        multiple: false,
      });
      if (!selected) return;
      zipPath = selected as string;
    }
    templateError = '';
    const result = await commands.importTemplateZip(zipPath);
    if (result.status === 'ok') {
      await loadUserTemplates();
    } else {
      templateError = result.error;
    }
  }

  // New file in project settings.
  // Template tokens:
  //   {N}       — Arabic digits (1, 2, 3 … natural; chinese for 第{N}章)
  //   {2N},{3N} — Arabic zero-padded to that width (001, 002, … for {3N})
  //   {CN}      — Chinese: 一, 二, 三 …
  //   {rN}      — Roman: I, II, III …
  //   {title}   — optional slot, filled with "Untitled" until an H1 lands
  const NEW_FILE_PRESETS = [
    '{title}',
    '第{N}章-{title}',
    '第{N}章',
    '第{CN}章',
    'Untitled {N}',
    'Chapter {N}',
    'Chapter {rN}',
    '{N}-{title}',
    '{2N}-{title}',
    '{3N}-{title}',
    '{date:YYMMDD}-{N}',
    '{date:YYYYMMDD}-{title}',
  ];

  let newFileTemplateInput = $state(newFileSettings.template);
  let newFileTemplateError = $state<string | null>(null);

  let newFileTemplatePreview = $derived.by<string>(() => {
    // Resolve macros first (matches createNewFileInProject), then number-infer.
    const macroCtx = makeTemplateContext({ projectDir: projectStore.dirPath });
    const resolvedRaw = resolveBody(newFileTemplateInput, macroCtx);
    const tmpl = parseTemplate(resolvedRaw);
    if (!tmpl) return '';
    const names: string[] = [];
    const folder: string[] = [];
    for (let i = 0; i < 3; i++) {
      const next = inferNextName(folder, tmpl);
      names.push(next);
      folder.push(next);
    }
    return names.join(', ');
  });

  function applyNewFileTemplate() {
    try {
      newFileSettings.setTemplate(newFileTemplateInput);
      newFileTemplateError = null;
    } catch (e) {
      newFileTemplateError = (e as Error).message;
    }
  }

  async function pickNewFileDefaultDir() {
    if (!platform.can('pick_directory')) return;
    const seed = settingsStore.effective.new_file.default_dir
      ?? projectStore.dirPath
      ?? undefined;
    const picked = await openDialog({ directory: true, multiple: false, defaultPath: seed });
    if (typeof picked !== 'string') return;
    await settingsStore.setDefaultDir(picked);
  }

  async function clearNewFileDefaultDir() {
    await settingsStore.setDefaultDir(null);
  }

  /**
   * Without a directory picker (mobile), the default folder is chosen from
   * the open project's root and the folders the file tree has loaded.
   */
  let projectFolderOptions = $derived.by<{ path: string; label: string }[]>(() => {
    const root = projectStore.dirPath;
    if (!root) return [];
    const options = [{ path: root, label: projectStore.name }];
    const walk = (nodes: FileNode[], prefix: string) => {
      for (const node of nodes) {
        if (!node.is_dir || node.name.startsWith('.')) continue;
        const label = `${prefix}/${node.name}`;
        options.push({ path: node.path, label });
        if (node.children) walk(node.children, label);
      }
    };
    walk(projectStore.files, projectStore.name);
    return options;
  });

  async function selectNewFileDefaultDir(value: string) {
    await settingsStore.setDefaultDir(value === '' ? null : value);
  }

  function selectNewFilePreset(p: string) {
    if (!p) return; // "Custom..." → leave input alone
    newFileTemplateInput = p;
    applyNewFileTemplate();
  }

  // Plugins
  import type { PluginInfo } from '$lib/ipc/commands';
  import PluginScaffoldDialog from '$lib/components/PluginScaffoldDialog.svelte';
  import HelpTooltip from '$lib/components/HelpTooltip.svelte';
  import { pluginSettings, requestOpenPanelSettings } from '$lib/stores/plugin-settings.svelte';
  import { extensionStore } from '$lib/stores/extensions.svelte';
  import { tabsStore } from '$lib/stores/tabs.svelte';
  import { IconClose, IconGear } from './icons';
  let plugins = $state<PluginInfo[]>([]);
  let pluginsLoaded = $state(false);

  // Synthetic entries for first-party native panels — they don't live on
  // disk so listPlugins() doesn't see them, but Settings should still
  // surface them with the same row UI (toggle + Configure).
  // i18n: re-derive on locale change so the AI Talk name + description
  // pick up the active language. Reading `i18n.locale` inside the $derived is
  // what creates the dependency.
  let nativePlugins = $derived<PluginInfo[]>(
    (() => {
      void i18n.locale; // track locale for reactivity
      return [
        {
          id: 'ai-talk',
          name: t('settings.plugins.aiTalk.name'),
          version: '0.1.0',
          description: t('settings.plugins.aiTalk.description'),
          author: 'Novelist',
          builtin: true,
          enabled: true,
          active: true,
          icon: null,
          ui: { type: 'panel', entry: 'native', label: t('settings.plugins.aiTalk.name'), file_extensions: null, width: null },
          permissions: ['ai:http'],
        },
      ];
    })()
  );

  let builtinPlugins = $derived([...nativePlugins, ...plugins.filter(p => p.builtin)]);
  let communityPlugins = $derived(plugins.filter(p => !p.builtin));

  async function loadPlugins() {
    const result = await commands.listPlugins();
    if (result.status === 'ok') {
      plugins = result.data;
    }
    pluginsLoaded = true;
  }

  function openPluginSettings(pluginId: string) {
    if (!pluginSettings.has(pluginId)) return;
    openSection(`plugin:${pluginId}`);
  }

  async function togglePluginEnabled(plugin: PluginInfo) {
    const newEnabled = !plugin.enabled;
    // Legacy path handles plugin host load/unload + global persistence.
    await commands.setPluginEnabled(plugin.id, newEnabled);
    // Also mirror into the unified settings layer. When a project is open
    // this records the delta in project.toml; otherwise it no-ops (global
    // already handled above).
    if (projectStore.dirPath) {
      await settingsStore.writePluginEnabled(plugin.id, newEnabled);
    }
    if (plugin.ui?.requires_app_reload) {
      extensionStore.recordPluginEnabledChange(plugin.id, newEnabled);
    } else if (plugin.ui) {
      await extensionStore.loadFromPlugins();
    }
    await loadPlugins();
  }

  let reloadingPluginId = $state<string | null>(null);
  async function reloadPlugin(plugin: PluginInfo) {
    if (!plugin.enabled || reloadingPluginId) return;
    reloadingPluginId = plugin.id;
    try {
      await commands.reloadPlugin(plugin.id);
      await loadPlugins();
    } finally {
      reloadingPluginId = null;
    }
  }

  let pluginAddMenuOpen = $state(false);
  let scaffoldDialogOpen = $state(false);
  /** iOS loads bundled plugins only: no add/create entry points there. */
  const pluginInstallAvailable = platform.can('plugin_install');
  /** Mobile has no file manager to reveal plugin folders in. */
  const revealAvailable = !platform.isMobile;

  async function openPluginsFolder() {
    pluginAddMenuOpen = false;
    if (!revealAvailable) return;
    const result = await commands.getPluginsDir();
    if (result.status === 'ok') {
      await commands.revealInFileManager(result.data);
    }
  }

  /** Plugin "Reload app": relaunch() skips the window close prompt, so ask here. */
  async function reloadApp() {
    if (!await tabsStore.promptUnsavedBeforeExit()) return;
    if (platform.isMobile) {
      location.reload();
      return;
    }
    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
  }

  function openScaffoldDialog() {
    pluginAddMenuOpen = false;
    if (!pluginInstallAvailable) return;
    scaffoldDialogOpen = true;
  }

  async function onPluginScaffolded(pluginPath: string) {
    scaffoldDialogOpen = false;
    await loadPlugins();
    if (revealAvailable) await commands.revealInFileManager(pluginPath);
  }

  let copyBtnLabel = $state('');
  $effect(() => { if (copyBtnLabel === '') copyBtnLabel = t('settings.plugins.copy'); });

  async function copyPromptToClipboard(e: MouseEvent) {
    e.stopPropagation();
    await navigator.clipboard.writeText(t('settings.plugins.helpPrompt'));
    copyBtnLabel = t('settings.plugins.copied');
    setTimeout(() => { copyBtnLabel = t('settings.plugins.copy'); }, 1500);
  }

  // Sync settings
  function emptySyncConfig(): SyncConfigMasked {
    return {
      enabled: false,
      webdav_url: '',
      remote_directory: DEFAULT_WEBDAV_DIRECTORY,
      username: '',
      password: '',
      interval_minutes: 30,
      legacy_remote_acknowledged: false,
      cloud_account: false,
    };
  }
  let syncConfig = $state<SyncConfigMasked>(emptySyncConfig());
  /** Keep optional account configuration separate from project file sync. */
  type SyncPane = 'cloud' | 'project' | 'account';
  const SYNC_PANES: readonly { id: SyncPane; labelKey: string }[] = [
    { id: 'cloud', labelKey: 'settings.sync.pane.cloud' },
    { id: 'project', labelKey: 'settings.sync.pane.project' },
    { id: 'account', labelKey: 'settings.sync.pane.account' },
  ];
  function syncPaneKeydown(event: KeyboardEvent, index: number) {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? SYNC_PANES.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % SYNC_PANES.length
      : event.key === 'ArrowLeft' ? (index + SYNC_PANES.length - 1) % SYNC_PANES.length : null;
    if (next === null) return;
    event.preventDefault();
    uiStore.syncSettingsPane = SYNC_PANES[next].id;
    (event.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }
  let syncDirectoryInput = $state(DEFAULT_WEBDAV_DIRECTORY);
  let syncUseEndpointFolder = $state(false);
  let syncConfigError = $state<string | null>(null);
  let syncDirectoryNotice = $state<string | null>(null);
  const syncDirectorySelection = $derived(syncUseEndpointFolder ? '' : syncDirectoryInput.trim() || null);
  const syncFolderPreview = $derived(syncDirectorySelection === null ? null : webdavDirectoryUrl(syncConfig.webdav_url, syncDirectorySelection));

  function directoryMode(directory: string | null): string {
    return t(directory === '' ? 'webdav.directory.modeEndpoint' : directory === DEFAULT_WEBDAV_DIRECTORY ? 'webdav.directory.modeDefault' : 'webdav.directory.modeCustom');
  }

  function validatedSyncDirectory(): string | null {
    try {
      if (!syncUseEndpointFolder && !syncDirectoryInput.trim()) throw new Error('empty_directory');
      return normalizeWebdavDirectory(syncUseEndpointFolder ? '' : syncDirectoryInput);
    } catch {
      syncConfigError = t('webdav.directory.invalid');
      return null;
    }
  }
  /** Project whose config is in `syncConfig`; edits only ever save there. */
  let syncLoadedFor = $state<string | null>(null);
  let syncLoaded = $derived(syncLoadedFor !== null && syncLoadedFor === projectStore.dirPath);
  let syncLoadingFor: string | null = null;
  let syncTestResult = $state<'idle' | 'testing' | 'success' | 'fail'>('idle');
  let syncTestGeneration = 0;
  function invalidateSyncTest() {
    syncTestGeneration++;
    syncTestResult = 'idle';
  }
  let syncInProgress = $state(false);
  let lastSyncTime = $state<string | null>(null);
  let syncErrors = $state<string[]>([]);
  let syncConflicts = $state<string[]>([]);
  let syncResolving = $state(false);
  let syncResolutionNotice = $state<string | null>(null);
  let syncResolutionError = $state<string | null>(null);
  /** Set when another device already migrated this project's legacy sync folder. */
  let adoptableProjectId = $state<string | null>(null);
  const latestManualStatus = $derived(projectSync.projectDir === projectStore.dirPath ? projectSync.lastStatus : null);
  const shownSyncErrors = $derived(latestManualStatus ? nonConflictErrors(latestManualStatus) : syncErrors);
  const shownSyncConflicts = $derived(latestManualStatus?.conflicts ?? syncConflicts);
  const shownLastSyncTime = $derived(latestManualStatus?.last_sync ?? lastSyncTime);
  const shownAdoptableProjectId = $derived(latestManualStatus?.adoptable_project_id ?? adoptableProjectId);


  async function loadSyncConfig(projectDir: string) {
    syncLoadingFor = projectDir;
    syncLoadedFor = null;
    invalidateSyncTest();
    lastSyncTime = null;
    syncErrors = [];
    syncConflicts = [];
    syncResolutionNotice = null;
    syncResolutionError = null;
    syncConfigError = null;
    syncDirectoryNotice = null;
    adoptableProjectId = null;
    let config = emptySyncConfig();
    try {
      const loaded = await invoke('get_sync_config', { projectDir }) as SyncConfigMasked;
      config = { ...loaded, remote_directory: loaded.remote_directory ?? '', legacy_remote_acknowledged: loaded.legacy_remote_acknowledged ?? false };
    } catch {
      if (syncLoadingFor === projectDir) {
        syncConfigError = t('settings.sync.loadFailed');
        syncLoadingFor = null;
      }
      return;
    }
    // A newer switch owns the form now.
    if (syncLoadingFor !== projectDir) return;
    syncLoadingFor = null;
    syncConfig = config;
    syncDirectoryInput = config.remote_directory || DEFAULT_WEBDAV_DIRECTORY;
    syncUseEndpointFolder = config.remote_directory === '';
    syncLoadedFor = projectDir;
  }

  async function saveSyncConfig(): Promise<boolean> {
    const projectDir = syncLoadedFor;
    if (!projectDir) return false;
    const directory = validatedSyncDirectory();
    if (directory === null) return false;
    const directoryChanged = directory !== syncConfig.remote_directory;
    const config = {
      ...syncConfig,
      remote_directory: directory,
      enabled: directoryChanged ? false : syncConfig.enabled,
      legacy_remote_acknowledged: directoryChanged ? false : syncConfig.legacy_remote_acknowledged,
    };
    syncConfigError = null;
    try {
      await invoke('save_sync_config', { projectDir, config });
      if (syncLoadedFor === projectDir) {
        syncConfig.remote_directory = directory;
        syncConfig.enabled = config.enabled;
        syncConfig.legacy_remote_acknowledged = config.legacy_remote_acknowledged;
        if (directoryChanged) syncDirectoryNotice = t('webdav.directory.changed');
      }
      window.dispatchEvent(new CustomEvent('novelist-sync-config-changed', { detail: { projectDir, source: 'settings' } }));
      return true;
    } catch {
      if (syncLoadedFor === projectDir) syncConfigError = t('settings.sync.saveFailed');
      return false;
    }
  }

  async function testConnection() {
    const projectDir = syncLoadedFor;
    if (!projectDir) return;
    const directory = validatedSyncDirectory();
    if (directory === null) return;
    syncConfigError = null;
    const generation = ++syncTestGeneration;
    syncTestResult = 'testing';
    try {
      // The backend swaps the masked password for the stored one.
      const ok = await invoke('test_sync_connection', {
        projectDir,
        webdavUrl: syncConfig.webdav_url,
        username: syncConfig.username,
        password: syncConfig.password,
        remoteDirectory: directory,
      }) as boolean;
      if (syncLoadedFor === projectDir && generation === syncTestGeneration) syncTestResult = ok ? 'success' : 'fail';
    } catch (e) {
      if (syncLoadedFor === projectDir && generation === syncTestGeneration) syncTestResult = 'fail';
    }
  }

  async function syncNow() {
    const projectDir = projectStore.dirPath;
    if (!projectDir || projectSync.busy) return;
    if (!await saveSyncConfig()) return;
    if (syncLoadedFor !== projectDir || projectStore.dirPath !== projectDir) return;
    syncInProgress = true;
    syncErrors = [];
    syncConflicts = [];
    syncResolutionNotice = null;
    syncResolutionError = null;
    adoptableProjectId = null;
    try {
      await syncCurrentProject({ onResult(status) {
      if (projectStore.dirPath === projectDir) {
        lastSyncTime = status.last_sync;
        syncErrors = nonConflictErrors(status);
        syncConflicts = status.conflicts;
        adoptableProjectId = status.adoptable_project_id ?? null;
      }
      } });
    } catch (e) {
      if (projectStore.dirPath === projectDir) syncErrors = [String(e)];
    }
    syncInProgress = false;
  }

  async function resolveSyncConflict(path: string, resolution: ConflictResolution) {
    const dir = projectStore.dirPath;
    if (!dir || syncResolving || projectSync.busy) return;
    syncResolving = true;
    syncResolutionNotice = null;
    syncResolutionError = null;
    syncErrors = [];
    try {
      const copy = await resolveProjectSyncConflict(dir, path, resolution);
      if (projectStore.dirPath !== dir) return;
      if (copy) syncResolutionNotice = t('cloud.conflict.copySaved', { path: copy });
      syncConflicts = [];
      await syncCurrentProject();
    } catch (error) {
      if (projectStore.dirPath === dir) syncResolutionError = error instanceof Error ? error.message : String(error);
    } finally {
      syncResolving = false;
    }
  }

  async function adoptSyncIdentity() {
    const projectDir = projectStore.dirPath;
    const projectId = shownAdoptableProjectId;
    if (!projectDir || !projectId) return;
    try {
      await invoke('adopt_sync_identity', { projectDir, projectId });
      adoptableProjectId = null;
      await syncNow();
    } catch (e) {
      syncErrors = [...syncErrors, String(e)];
    }
  }

  async function setSyncEnabled(checked: boolean) {
    const projectDir = syncLoadedFor;
    const previous = syncConfig.enabled;
    syncConfig.enabled = checked;
    const saved = await saveSyncConfig();
    if (syncLoadedFor !== projectDir) return;
    if (!saved) syncConfig.enabled = previous;
    else if (checked && syncConfig.enabled) syncDirectoryNotice = null;
  }

  let configTransferStatus = $state<'idle' | 'copying' | 'pasting' | 'success' | 'error'>('idle');
  let configTransferError = $state('');

  async function copyConfigToClipboard() {
    const projectDir = projectStore.dirPath;
    if (!projectDir) return;
    configTransferStatus = 'copying';
    configTransferError = '';
    try {
      const exportedSync: unknown = await invoke('export_sync_config', { projectDir });
      if (!isTransferSyncConfig(exportedSync)) throw new Error('同步配置格式无效');
      const payload = await encodeConfigTransfer({
        version: 2,
        exportedAt: new Date().toISOString(),
        aiTalk: aiTalkSettings.value,
        sync: exportedSync,
      });
      await navigator.clipboard.writeText(payload);
      configTransferStatus = 'success';
    } catch (error) {
      configTransferStatus = 'error';
      configTransferError = error instanceof Error ? error.message : String(error);
    }
  }

  async function pasteConfigFromClipboard() {
    const projectDir = projectStore.dirPath;
    if (!projectDir) return;
    configTransferStatus = 'pasting';
    configTransferError = '';
    try {
      const payload = await decodeConfigTransfer(await navigator.clipboard.readText());
      await invoke('import_sync_config', { projectDir, config: payload.sync });
      aiTalkSettings.update(payload.aiTalk);
      await loadSyncConfig(projectDir);
      // Re-arm background sync; without this an imported config stays idle
      // until the project is reopened.
      window.dispatchEvent(new CustomEvent('novelist-sync-config-changed', { detail: { projectDir, source: 'settings' } }));
      configTransferStatus = 'success';
    } catch (error) {
      configTransferStatus = 'error';
      configTransferError = error instanceof Error ? error.message : String(error);
    }
  }

  // Shortcut recording state
  let recordingCommandId = $state<string | null>(null);

  // Shortcut search — matches against label, canonical ("Cmd+Shift+P"), and
  // display form ("⇧⌘P"). Case-insensitive substring match; spaces ignored so
  // "⌘ P" and "cmd+shift+p" both work.
  let shortcutSearch = $state('');

  function matchesSearch(cmdId: string, query: string): boolean {
    const canonical = shortcutsStore.get(cmdId);
    return matchesShortcutQuery(
      shortcutsStore.labels[cmdId] ?? '',
      canonical,
      formatShortcut(canonical),
      query,
    );
  }

  let filteredAppCommandIds = $derived(
    shortcutsStore.appCommandIds.filter(id => matchesSearch(id, shortcutSearch))
  );
  let filteredEditorCommandIds = $derived(
    editorCommandIds.filter(id => matchesSearch(id, shortcutSearch))
  );
  let shortcutSearchHasResults = $derived(
    filteredAppCommandIds.length + filteredEditorCommandIds.length > 0
  );

  function startRecording(commandId: string) {
    recordingCommandId = commandId;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (recordingCommandId) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        // Cancel recording
        recordingCommandId = null;
        return;
      }
      const shortcut = buildShortcutString(e);
      if (shortcut) {
        shortcutsStore.set(recordingCommandId, shortcut);
        recordingCommandId = null;
      }
      return;
    }
    if (isImeComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (phoneLayout && phoneSectionOpen) void showPhoneSectionList();
      else onClose();
    }
  }

  $effect(() => {
    if (activeSection === 'templates' && !templatesLoaded) {
      loadUserTemplates();
    }
  });

  $effect(() => {
    if (activeSection === 'plugins' && !pluginsLoaded) {
      loadPlugins();
    }
  });

  // Reload the sync form for whichever project is open: Settings can stay
  // open across a project switch, and A's URL/username must not save into B.
  $effect(() => {
    const projectDir = projectStore.dirPath;
    if (activeSection !== 'sync' || !projectDir) return;
    if (untrack(() => syncLoadedFor) === projectDir || syncLoadingFor === projectDir) return;
    void loadSyncConfig(projectDir);
  });

  onMount(() => {
    const refresh = () => {
      const projectDir = projectStore.dirPath;
      if (projectDir) void loadSyncConfig(projectDir);
    };
    const refreshProject = (event: Event) => {
      const detail = (event as CustomEvent<{ projectDir?: string; source?: string }>).detail;
      if (detail?.projectDir === projectStore.dirPath && detail.source !== 'settings') refresh();
    };
    window.addEventListener('novelist-webdav-connection-changed', refresh);
    window.addEventListener('novelist-sync-config-changed', refreshProject);
    return () => {
      window.removeEventListener('novelist-webdav-connection-changed', refresh);
      window.removeEventListener('novelist-sync-config-changed', refreshProject);
    };
  });
</script>

<svelte:window onkeydown={handleKeydown} onclick={() => { pluginAddMenuOpen = false; }} />

{#snippet pluginCard(plugin: PluginInfo)}
  <div class="rounded p-3" style="background: var(--novelist-bg-secondary); border: 1px solid var(--novelist-border);">
    <div class="flex items-center justify-between">
      <div class="flex-1 min-w-0 mr-3">
        <div class="flex items-center gap-2">
          <span class="text-sm font-medium">{plugin.name}</span>
          <span class="text-xs" style="color: var(--novelist-text-secondary);">v{plugin.version}</span>
          {#if plugin.builtin}
            <span class="text-xs px-1.5 py-0.5 rounded" style="background: color-mix(in srgb, var(--novelist-accent) 15%, transparent); color: var(--novelist-accent); font-size: 10px;">{t('settings.plugins.builtinBadge')}</span>
          {/if}
        </div>
        {#if plugin.description}
          <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">{plugin.description}</div>
        {/if}
        <div class="text-xs mt-1" style="color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); opacity: 0.7;">
          {#if plugin.author}{plugin.author} &middot; {/if}{plugin.permissions.join(', ')}
        </div>
      </div>
      <div class="shrink-0 flex items-center gap-2">
        {#if pluginSettings.has(plugin.id)}
          <button
            type="button"
            class="w-6 h-6 flex items-center justify-center rounded text-xs cursor-pointer transition-opacity"
            style="background: var(--novelist-bg-tertiary, rgba(127,127,127,0.1)); color: var(--novelist-text-secondary);"
            title="Configure"
            aria-label="Configure {plugin.name}"
            data-testid="plugin-configure-{plugin.id}"
            onclick={() => openPluginSettings(plugin.id)}
          ><IconGear size={12} /></button>
        {/if}
        <button
          type="button"
          class="w-6 h-6 flex items-center justify-center rounded text-xs cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 transition-opacity"
          style="background: var(--novelist-bg-tertiary, rgba(127,127,127,0.1)); color: var(--novelist-text-secondary);"
          title={t('settings.plugins.reload')}
          aria-label={t('settings.plugins.reload')}
          data-testid="plugin-reload-{plugin.id}"
          disabled={!plugin.enabled || reloadingPluginId === plugin.id || plugin.id === 'ai-talk' || plugin.ui?.requires_app_reload}
          onclick={() => reloadPlugin(plugin)}
        >
          <span class="inline-block" style="transform: {reloadingPluginId === plugin.id ? 'rotate(360deg)' : 'none'}; transition: transform 0.6s;">↻</span>
        </button>
        <SettingsSwitch
          checked={plugin.enabled}
          disabled={plugin.id === 'ai-talk'}
          title={plugin.id === 'ai-talk' ? t('settings.plugins.section.builtinAlwaysOn') : ''}
          ariaLabel={plugin.name}
          onCheckedChange={() => togglePluginEnabled(plugin)}
        />
      </div>
    </div>
  </div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fixed inset-0 z-50 flex items-center justify-center"
  class:settings-overlay-touch={platform.touchShell}
  data-testid="settings-overlay"
  style="background: rgba(0,0,0,0.4);"
  onclick={onClose}
>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="settings-dialog rounded-lg shadow-xl w-full flex flex-col overflow-hidden"
    class:settings-dialog-phone={phoneLayout}
    class:settings-dialog-mobile={platform.isMobile}
    class:settings-dialog-touch={platform.touchShell}
    data-testid="settings-dialog"
    role="dialog"
    aria-modal="true"
    aria-label={t('settings.dialogLabel')}
    tabindex="-1"
    use:focusTrap
    bind:this={dialogEl}
    style="background: var(--novelist-bg); color: var(--novelist-text);"
    onclick={(e) => e.stopPropagation()}
  >
    {#if phoneLayout}
      <div class="settings-phone-header" data-testid="settings-phone-header">
        {#if phoneSectionOpen}
          <button
            type="button"
            class="settings-phone-icon-btn"
            data-testid="settings-phone-back"
            aria-label={t('settings.mobile.back')}
            title={t('settings.mobile.back')}
            bind:this={phoneBackButton}
            onclick={showPhoneSectionList}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
        {:else}
          <span class="settings-phone-icon-spacer" aria-hidden="true"></span>
        {/if}
        <h2 class="settings-phone-title" data-testid="settings-phone-title">
          {phoneSectionOpen ? sectionLabel(activeSection) : t('settings.dialogLabel')}
        </h2>
        <button
          type="button"
          class="settings-phone-icon-btn"
          data-testid="settings-phone-close"
          aria-label={t('settings.mobile.close')}
          title={t('settings.mobile.close')}
          onclick={onClose}
        ><IconClose size={18} /></button>
      </div>
    {/if}
    {#if !platform.isMobile}
      <PortableModeBanner />
    {/if}
    <div class="flex flex-1 min-h-0">
    {#if !phoneLayout || !phoneSectionOpen}
    <!-- Left nav -->
    <nav class="settings-nav shrink-0 flex flex-col py-3" data-testid="settings-nav" aria-label={t('settings.mobile.sections')}>
      <div class="px-3 mb-2">
        <input
          type="search"
          data-testid="settings-search-input"
          bind:value={searchQuery}
          placeholder={t('settings.search.placeholder')}
          class="w-full px-2 py-1 text-xs rounded"
          style="background: var(--novelist-input-bg, var(--novelist-bg)); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
          onkeydown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === 'Enter' && searchResults.length > 0) {
              e.preventDefault();
              jumpToResult(searchResults[0]);
            } else if (e.key === 'Escape') {
              searchQuery = '';
            }
          }}
        />
      </div>

      {#if searchQuery.trim().length === 0}
        {#each CORE_SECTIONS as section}
          <button
            class="settings-nav-item text-left px-4 py-2 text-sm cursor-pointer"
            data-testid="settings-section-{section.id}"
            style="background: {activeSection === section.id ? 'var(--novelist-sidebar-active)' : 'transparent'}; color: {activeSection === section.id ? 'var(--novelist-accent)' : 'var(--novelist-text)'}; border: none; font-weight: {activeSection === section.id ? '600' : '400'};"
            onclick={() => openSection(section.id)}
          >{t(section.labelKey)}{#if phoneLayout}<span class="settings-nav-chevron" aria-hidden="true">›</span>{/if}</button>
        {/each}

        {#if pluginSettings.list().length > 0}
          <div class="mt-2 px-4 py-1 text-[10px] uppercase tracking-wide" style="color: var(--novelist-text-secondary); opacity: 0.7;">{t('settings.plugins.section.pluginSettings')}</div>
          {#each pluginSettings.list() as entry}
            {@const sectionId = `plugin:${entry.pluginId}`}
            {@const localizedLabel = entry.labelKey ? t(entry.labelKey) : (entry.label ?? entry.pluginId)}
            <button
              class="settings-nav-item text-left px-4 py-2 text-sm cursor-pointer"
              data-testid="settings-section-{sectionId}"
              style="background: {activeSection === sectionId ? 'var(--novelist-sidebar-active)' : 'transparent'}; color: {activeSection === sectionId ? 'var(--novelist-accent)' : 'var(--novelist-text)'}; border: none; font-weight: {activeSection === sectionId ? '600' : '400'};"
              onclick={() => openSection(sectionId)}
            >{localizedLabel}{#if phoneLayout}<span class="settings-nav-chevron" aria-hidden="true">›</span>{/if}</button>
          {/each}
        {/if}
      {:else}
        <!-- Search results: flat list grouped by section -->
        <div class="overflow-y-auto" data-testid="settings-search-results">
          {#if searchResults.length === 0}
            <div class="px-4 py-3 text-xs" style="color: var(--novelist-text-secondary);">
              {t('settings.search.noResults')}
            </div>
          {:else}
            {#each groupedResults as group (group.sectionId)}
              <div class="px-4 py-1 text-[10px] uppercase tracking-wide" style="color: var(--novelist-text-secondary); opacity: 0.7;">
                {t(group.sectionLabelKey)}
              </div>
              {#each group.items as item (item.id)}
                <button
                  class="text-left px-4 py-1.5 text-xs cursor-pointer w-full"
                  data-testid="settings-search-result-{item.id}"
                  style="background: transparent; color: var(--novelist-text); border: none;"
                  onclick={() => jumpToResult(item)}
                >{item.labelKey === '__plugin__' ? (item.keywords?.[0] ?? item.id) : t(item.labelKey)}</button>
              {/each}
            {/each}
          {/if}
        </div>
      {/if}

      {#if !phoneLayout}
        <div class="flex-1"></div>
        <button
          class="text-xs px-4 py-2 cursor-pointer"
          style="color: var(--novelist-text-secondary); background: none; border: none;"
          onclick={onClose}
        >{t('settings.close')}</button>
      {/if}
    </nav>
    {/if}

    {#if !phoneLayout || phoneSectionOpen}
    <!-- Right content -->
    <div class="settings-content flex-1 overflow-y-auto px-5 py-4" data-testid="settings-content">

      {#if activeSection === 'editor'}
        <h3 class="text-xs font-semibold uppercase tracking-wide mb-4" style="color: var(--novelist-text-secondary);">{t('settings.editor')}</h3>

        <div class="settings-group">
          <h4 class="settings-group-title">{t('settings.group.general')}</h4>
          <div class="settings-row">
            <label for="settings-language" class="settings-row-label">{t('settings.language')}</label>
            <select
              id="settings-language"
              class="settings-control"
              value={i18n.locale}
              onchange={(e) => i18n.setLocale((e.target as HTMLSelectElement).value as Locale)}
            >
              {#each i18n.availableLocales as loc}
                <option value={loc.code}>{loc.nativeName}</option>
              {/each}
            </select>
          </div>
          <div class="settings-row">
            <label for="settings-autosave" class="settings-row-label">{t('settings.autoSave')}</label>
            <select id="settings-autosave" class="settings-control" value={settings.autoSaveMinutes} onchange={(e) => uiStore.updateEditorSettings({ autoSaveMinutes: Number((e.target as HTMLSelectElement).value) })}>
              <option value={0}>{t('settings.autoSave.off')}</option>
              <option value={1}>{t('settings.autoSave.1min')}</option>
              <option value={2}>{t('settings.autoSave.2min')}</option>
              <option value={5}>{t('settings.autoSave.5min')}</option>
              <option value={10}>{t('settings.autoSave.10min')}</option>
            </select>
          </div>
          <p class="settings-hint" data-testid="autosave-sync-hint">{t('settings.autoSave.syncHint')}</p>
          <div class="settings-row">
            <label for="settings-indent" class="settings-row-label">{t('settings.tabIndent')}</label>
            <select id="settings-indent" class="settings-control" value={settings.indentStyle} onchange={(e) => { const v = (e.target as HTMLSelectElement).value; uiStore.updateEditorSettings({ indentStyle: v === 'tab' ? 'tab' : Number(v) }); }}>
              <option value={2}>{t('settings.indent.2spaces')}</option>
              <option value={4}>{t('settings.indent.4spaces')}</option>
              <option value={8}>{t('settings.indent.8spaces')}</option>
              <option value="tab">{t('settings.indent.tab')}</option>
            </select>
          </div>
        </div>

        <div class="settings-group">
          <h4 class="settings-group-title">{t('settings.group.writingSurface')}</h4>
          <div class="settings-row">
            <label for="settings-font" class="settings-row-label">{t('settings.font')}</label>
            <select id="settings-font" class="settings-control settings-control-wide" value={settings.fontFamily} onchange={(e) => uiStore.updateEditorSettings({ fontFamily: (e.target as HTMLSelectElement).value })}>
              {#each fontOptions as opt}<option value={opt.value}>{opt.label}</option>{/each}
            </select>
          </div>
          <div class="settings-row">
            <label for="settings-size" class="settings-row-label">{t('settings.size')}</label>
            <select id="settings-size" class="settings-control" value={settings.fontSize} onchange={(e) => uiStore.updateEditorSettings({ fontSize: Number((e.target as HTMLSelectElement).value) })}>
              {#each fontSizeOptions as size}<option value={size}>{size}px</option>{/each}
            </select>
          </div>
          <div class="settings-row">
            <label for="settings-line-height" class="settings-row-label">{t('settings.lineHeight')}</label>
            <select id="settings-line-height" class="settings-control" value={settings.lineHeight} onchange={(e) => uiStore.updateEditorSettings({ lineHeight: Number((e.target as HTMLSelectElement).value) })}>
              {#each lineHeightOptions as lh}<option value={lh}>{lh}</option>{/each}
            </select>
          </div>
          <div class="settings-row">
            <label for="settings-width" class="settings-row-label">{t('settings.width')}</label>
            <div class="settings-range-control">
              <input
                id="settings-width"
                type="range"
                min="480"
                max="1600"
                step="20"
                value={Math.min(settings.maxWidth, 1600)}
                oninput={(e) => setEditorMaxWidth(Number((e.target as HTMLInputElement).value))}
              />
              <input
                type="number"
                min="480"
                max="9999"
                step="20"
                value={settings.maxWidth}
                oninput={(e) => setEditorMaxWidth(Number((e.target as HTMLInputElement).value))}
                class="settings-control settings-number-control"
              />
            </div>
          </div>
          <div class="settings-preview" style="font-family: {settings.fontFamily}; font-size: {settings.fontSize}px; line-height: {settings.lineHeight};">
            The quick brown fox jumps over the lazy dog.<br/>
            落霞与孤鹜齐飞，秋水共长天一色。
          </div>
        </div>

        <div class="settings-group">
          <h4 class="settings-group-title">{t('settings.group.editorBehavior')}</h4>
          <div class="settings-row">
            <span class="settings-row-label">{t('settings.highlightMatches')}</span>
            <SettingsSwitch
              id="settings-highlight"
              checked={settings.highlightMatches}
              ariaLabel={t('settings.highlightMatches')}
              onCheckedChange={(checked) => uiStore.updateEditorSettings({ highlightMatches: checked })}
            />
          </div>
          <div class="settings-row">
            <span class="settings-row-label">{t('settings.renderImages')}</span>
            <SettingsSwitch
              id="settings-render-images"
              checked={settings.renderImages}
              ariaLabel={t('settings.renderImages')}
              onCheckedChange={(checked) => uiStore.updateEditorSettings({ renderImages: checked })}
            />
          </div>
          <div class="settings-row">
            <div class="min-w-0 pr-3">
              <span class="settings-row-label block">{t('settings.showLineNumbers')}</span>
              <span class="block text-xs mt-0.5" style="color: var(--novelist-text-tertiary);">{t('settings.showLineNumbersHint')}</span>
            </div>
            <SettingsSwitch
              id="settings-line-numbers"
              testId="settings-line-numbers"
              checked={settings.showLineNumbers}
              ariaLabel={t('settings.showLineNumbers')}
              onCheckedChange={(checked) => uiStore.updateEditorSettings({ showLineNumbers: checked })}
            />
          </div>
        </div>

        <div class="settings-group">
          <h4 class="settings-group-title">{t('settings.group.sidebar')}</h4>
          <div class="settings-row">
            <label for="settings-sidebar-font-size" class="settings-row-label">{t('settings.sidebar.fontSize')}</label>
            <input
              id="settings-sidebar-font-size"
              data-testid="settings-sidebar-font-size"
              type="number"
              min={sidebarFontSizeMin}
              max={sidebarFontSizeMax}
              step="1"
              value={settingsStore.effective.view.sidebar_font_size}
              oninput={(e) => setSidebarFontSize(Number((e.target as HTMLInputElement).value))}
              class="settings-control settings-number-control"
            />
          </div>
          <SettingsSwitch
            checked={settingsStore.effective.view.wrap_file_names}
            testId="settings-sidebar-wrap-filenames"
            label={t('settings.sidebar.wrapFileNames')}
            description={t('settings.sidebar.wrapFileNamesHint')}
            onCheckedChange={(checked) => settingsStore.writeView({ wrap_file_names: checked })}
          />
        </div>

        <div class="settings-group" data-testid="settings-newfile-section">
          <h4 class="settings-group-title">
            {t('settings.editor.newFile.heading')}
          </h4>

          <div class="mb-4">
            <div class="text-sm mb-1 flex items-center gap-2">
              <span>{t('settings.editor.newFile.template')}</span>
              <MacroHint />
            </div>
            <div class="settings-inline-controls flex gap-2 items-center">
              <input
                type="text"
                data-testid="settings-newfile-template"
                bind:value={newFileTemplateInput}
                onblur={applyNewFileTemplate}
                class="flex-1 px-2 py-1 rounded"
                style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              />
              <select
                data-testid="settings-newfile-preset"
                onchange={(e) => selectNewFilePreset(e.currentTarget.value)}
                class="px-2 py-1 rounded"
                style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              >
                <option value="">{t('settings.editor.newFile.presetCustom')}</option>
                {#each NEW_FILE_PRESETS as p}
                  <option value={p}>{p}</option>
                {/each}
              </select>
            </div>
            <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
              {t('settings.editor.newFile.templateHint')}
            </div>
            {#if newFileTemplateError}
              <div class="text-xs mt-1" style="color: var(--novelist-error, #c44);">{newFileTemplateError}</div>
            {:else if newFileTemplatePreview}
              <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
                {t('settings.editor.newFile.templatePreview')}: {newFileTemplatePreview}
              </div>
            {/if}
          </div>

          <div class="mt-4" data-testid="settings-newfile-defaultdir">
            <div class="text-sm mb-1">{t('settings.editor.newFile.defaultDir')}</div>
            {#if platform.can('pick_directory')}
              <div class="flex gap-2 items-center">
                <input
                  type="text"
                  readonly
                  data-testid="settings-newfile-defaultdir-display"
                  value={settingsStore.effective.new_file.default_dir ?? t('settings.editor.newFile.defaultDirFollowLastUsed')}
                  class="flex-1 px-2 py-1 rounded"
                  style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
                />
                <button
                  type="button"
                  class="px-2 py-1 rounded"
                  style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
                  data-testid="settings-newfile-defaultdir-pick"
                  onclick={pickNewFileDefaultDir}
                >{t('settings.editor.newFile.defaultDirPick')}</button>
                {#if settingsStore.effective.new_file.default_dir}
                  <button
                    type="button"
                    class="px-2 py-1 rounded"
                    style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
                    data-testid="settings-newfile-defaultdir-clear"
                    onclick={clearNewFileDefaultDir}
                  >{t('settings.editor.newFile.defaultDirClear')}</button>
                {/if}
              </div>
            {:else}
              {@const defaultDir = settingsStore.effective.new_file.default_dir}
              <select
                data-testid="settings-newfile-defaultdir-select"
                aria-label={t('settings.editor.newFile.defaultDir')}
                class="w-full px-2 py-1 rounded"
                style="background: var(--novelist-input-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
                value={defaultDir ?? ''}
                onchange={(e) => selectNewFileDefaultDir(e.currentTarget.value)}
              >
                <option value="">{t('settings.editor.newFile.defaultDirFollowLastUsed')}</option>
                {#if defaultDir && !projectFolderOptions.some((folder) => folder.path === defaultDir)}
                  <option value={defaultDir}>{defaultDir}</option>
                {/if}
                {#each projectFolderOptions as folder (folder.path)}
                  <option value={folder.path}>{folder.label}</option>
                {/each}
              </select>
              {#if !projectStore.dirPath}
                <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
                  {t('settings.editor.newFile.defaultDirOpenProject')}
                </div>
              {/if}
            {/if}
            <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
              {t('settings.editor.newFile.defaultDirHint', { shortcut: newFileShortcutLabel })}
            </div>
          </div>
        </div>

        <div class="settings-group" data-testid="settings-snapshot-section">
          <h4 class="settings-group-title">{t('settings.snapshot')}</h4>
          <div class="settings-row">
            <label for="settings-snapshot-maxcount" class="settings-row-label">{t('settings.snapshot.maxCount')}</label>
            <input
              id="settings-snapshot-maxcount"
              data-testid="settings-snapshot-maxcount"
              type="number"
              min="1"
              max="10000"
              step="1"
              value={settingsStore.effective.snapshot.max_count}
              onchange={(e) => setSnapshotMaxCount(Number((e.target as HTMLInputElement).value))}
              class="settings-control settings-number-control"
            />
          </div>
          <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
            {t('settings.snapshot.maxCountHint')}
          </div>
          <div class="settings-row">
            <label for="settings-snapshot-mininterval" class="settings-row-label">{t('settings.snapshot.minInterval')}</label>
            <div class="settings-range-control">
              <input
                id="settings-snapshot-mininterval"
                data-testid="settings-snapshot-mininterval"
                type="number"
                min="0"
                max="10080"
                step="1"
                value={settingsStore.effective.snapshot.min_interval_minutes}
                onchange={(e) => setSnapshotMinInterval(Number((e.target as HTMLInputElement).value))}
                class="settings-control settings-number-control"
              />
              <span class="text-xs" style="color: var(--novelist-text-secondary);">{t('settings.snapshot.minIntervalUnit')}</span>
            </div>
          </div>
          <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
            {t('settings.snapshot.minIntervalHint')}
          </div>
          <div class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
            {t('settings.snapshot.webdavHint')}
          </div>
        </div>

        {#if platform.can('agent_bridge') && agentBridgeStore.status.available}
          <div class="settings-group" data-testid="settings-agent-section">
            <h4 class="settings-group-title">{t('settings.group.agents')}</h4>
            <SettingsSwitch
              label={t('settings.agentBridge')}
              description={t('settings.agentBridge.hint')}
              checked={agentBridgeStore.status.enabled}
              disabled={agentBridgeStore.busy}
              testId="settings-agent-bridge-switch"
              onCheckedChange={(v) => agentBridgeStore.setEnabled(v)}
            />
            {#if agentBridgeStore.status.error}
              <div class="text-xs mt-1" style="color: var(--novelist-danger, #c0392b);" data-testid="settings-agent-bridge-error">
                {t('settings.agentBridge.error', { detail: agentBridgeStore.status.error })}
              </div>
            {/if}
            {#if agentBridgeStore.connected}
              <div class="flex items-center gap-2 text-xs mt-2" style="color: var(--novelist-text-secondary);">
                <span data-testid="settings-agent-bridge-clients">{t('settings.agentBridge.connected', { names: agentBridgeStore.status.clients.join(', ') })}</span>
                <button
                  type="button"
                  class="text-xs px-2 py-0.5 rounded"
                  style="border: 1px solid var(--novelist-border); color: var(--novelist-text);"
                  data-testid="settings-agent-bridge-disconnect"
                  onclick={() => agentBridgeStore.disconnect()}
                >{t('settings.agentBridge.disconnect')}</button>
              </div>
            {/if}
          </div>
        {/if}

        {#if !platform.isMobile}
          <div class="settings-group" data-testid="settings-developer-section">
            <h4 class="settings-group-title">{t('settings.group.developer')}</h4>
            <SettingsSwitch
              label={t('settings.developerMode')}
              description={t('settings.developerMode.hint')}
              checked={uiStore.developerMode}
              testId="settings-developer-mode-switch"
              onCheckedChange={(v) => uiStore.setDeveloperMode(v)}
            />
          </div>
        {/if}

      {:else if activeSection === 'theme'}
        <h3 class="text-xs font-semibold uppercase tracking-wide mb-4" style="color: var(--novelist-text-secondary);">{t('settings.theme')}</h3>

        <div class="grid grid-cols-2 gap-2">
          {#each themeOptions as theme}
            <div class="relative">
              <button
                class="rounded-lg p-3 text-left cursor-pointer w-full"
                style="
                  border: 2px solid {uiStore.themeId === theme.id ? 'var(--novelist-accent)' : 'var(--novelist-border)'};
                  background: {theme.id === 'system' ? 'var(--novelist-bg-secondary)' : theme.dark ? '#1e1e1e' : '#f8f8f8'};
                  color: {theme.id === 'system' ? 'var(--novelist-text)' : theme.dark ? '#d4d4d4' : '#2c2c2c'};
                "
                onclick={() => uiStore.setTheme(theme.id)}
              >
                <div class="text-sm font-medium mb-1">{theme.name}</div>
                <div class="text-xs" style="opacity: 0.6">{theme.id === 'system' ? t('settings.theme.system') : theme.dark ? t('settings.theme.dark') : t('settings.theme.light')}</div>
              </button>
              {#if theme.id.startsWith('typora-')}
                <button
                  class="settings-theme-delete absolute top-1 right-1 rounded-full cursor-pointer"
                  style="width: 18px; height: 18px; font-size: 10px; line-height: 1; background: rgba(255,0,0,0.15); color: #e55; border: none; display: flex; align-items: center; justify-content: center;"
                  onclick={(e) => { e.stopPropagation(); deleteCustomTheme(theme.id); }}
                  title="Delete imported theme"
                >&times;</button>
              {/if}
            </div>
          {/each}
        </div>

        <div class="mt-3">
          <button
            class="text-sm px-3 py-1.5 rounded cursor-pointer w-full"
            style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
            onclick={importTyporaTheme}
          >{t('settings.theme.importTypora')}</button>
        </div>

        <div class="mt-4 text-xs" style="color: var(--novelist-text-secondary);">
          {t('settings.theme.importHint')} <code style="background: var(--novelist-code-bg); padding: 1px 4px; border-radius: 3px;">src/lib/themes.ts</code> {t('settings.theme.forCustom')}
        </div>

      {:else if activeSection === 'shortcuts'}
        <h3 class="text-xs font-semibold uppercase tracking-wide mb-4" style="color: var(--novelist-text-secondary);">{t('settings.shortcuts')}</h3>

        <!-- Search -->
        <div class="mb-4 relative">
          <input
            type="text"
            class="w-full text-sm px-3 py-2 pr-8 rounded"
            style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border); outline: none;"
            placeholder={t('settings.shortcuts.searchPlaceholder', { paletteShortcut: paletteShortcutExample, boldShortcut: boldShortcutExample })}
            bind:value={shortcutSearch}
            data-testid="shortcut-search-input"
          />
          {#if shortcutSearch}
            <button
              class="absolute top-1/2 right-2 -translate-y-1/2 text-xs px-1 cursor-pointer"
              style="background: none; border: none; color: var(--novelist-text-secondary);"
              onclick={() => { shortcutSearch = ''; }}
              aria-label="clear"
            >×</button>
          {/if}
        </div>

        {#if !shortcutSearchHasResults}
          <div class="text-sm py-6 text-center" style="color: var(--novelist-text-secondary);" data-testid="shortcut-search-empty">
            {t('settings.shortcuts.noMatches')}
          </div>
        {/if}

        <!-- App shortcuts -->
        {#if filteredAppCommandIds.length > 0}
        <div class="mb-4">
          <div class="text-xs font-semibold mb-2" style="color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); text-transform: uppercase; letter-spacing: 0.05em;">{t('settings.shortcuts.application')}</div>
          <div class="space-y-1">
            {#each filteredAppCommandIds as cmdId}
              {@const currentShortcut = shortcutsStore.get(cmdId)}
              {@const isCustom = shortcutsStore.isCustomized(cmdId)}
              {@const isRecording = recordingCommandId === cmdId}
              <div class="flex items-center justify-between py-2 px-2 rounded" style="background: {isRecording ? 'color-mix(in srgb, var(--novelist-accent) 10%, transparent)' : 'transparent'};">
                <span class="text-sm" style="color: var(--novelist-text);">{shortcutsStore.labels[cmdId]}</span>
                <div class="flex items-center gap-2">
                  {#if isRecording}
                    <span class="text-xs px-2 py-1 rounded" style="background: var(--novelist-accent); color: var(--novelist-on-accent); animation: pulse 1s infinite;">{t('settings.shortcuts.pressKeys')}</span>
                  {:else}
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <span
                      class="settings-shortcut-badge text-xs px-2 py-1 rounded cursor-pointer"
                      style="background: rgba(255, 255, 255, 0.08); color: {isCustom ? 'var(--novelist-accent)' : 'var(--novelist-text-secondary)'}; font-family: monospace; border: 1px solid {isCustom ? 'var(--novelist-accent)' : 'transparent'};"
                      onclick={() => startRecording(cmdId)}
                      title={t('settings.shortcuts.clickToChange')}
                    >{formatShortcut(currentShortcut) || '—'}</span>
                  {/if}
                  {#if isCustom && !isRecording}
                    <button
                      class="text-xs px-1 py-0.5 rounded cursor-pointer"
                      style="background: none; border: 1px solid var(--novelist-border); color: var(--novelist-text-secondary); font-size: 10px;"
                      onclick={() => shortcutsStore.reset(cmdId)}
                      title={t('settings.shortcuts.resetToDefault')}
                    >{t('settings.shortcuts.reset')}</button>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        </div>
        {/if}

        <!-- Editor shortcuts -->
        {#if filteredEditorCommandIds.length > 0}
        <div class="mb-4">
          <div class="text-xs font-semibold mb-2" style="color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); text-transform: uppercase; letter-spacing: 0.05em;">{t('settings.shortcuts.editorFormatting')}</div>
          <div class="space-y-1">
            {#each filteredEditorCommandIds as cmdId}
              {@const currentShortcut = shortcutsStore.get(cmdId)}
              {@const isCustom = shortcutsStore.isCustomized(cmdId)}
              {@const isRecording = recordingCommandId === cmdId}
              <div class="flex items-center justify-between py-2 px-2 rounded" style="background: {isRecording ? 'color-mix(in srgb, var(--novelist-accent) 10%, transparent)' : 'transparent'};">
                <span class="text-sm" style="color: var(--novelist-text);">{shortcutsStore.labels[cmdId]}</span>
                <div class="flex items-center gap-2">
                  {#if isRecording}
                    <span class="text-xs px-2 py-1 rounded" style="background: var(--novelist-accent); color: var(--novelist-on-accent); animation: pulse 1s infinite;">{t('settings.shortcuts.pressKeys')}</span>
                  {:else}
                    <!-- svelte-ignore a11y_click_events_have_key_events -->
                    <!-- svelte-ignore a11y_no_static_element_interactions -->
                    <span
                      class="settings-shortcut-badge text-xs px-2 py-1 rounded cursor-pointer"
                      style="background: rgba(255, 255, 255, 0.08); color: {isCustom ? 'var(--novelist-accent)' : 'var(--novelist-text-secondary)'}; font-family: monospace; border: 1px solid {isCustom ? 'var(--novelist-accent)' : 'transparent'};"
                      onclick={() => startRecording(cmdId)}
                      title={t('settings.shortcuts.clickToChange')}
                    >{formatShortcut(currentShortcut) || '—'}</span>
                  {/if}
                  {#if isCustom && !isRecording}
                    <button
                      class="text-xs px-1 py-0.5 rounded cursor-pointer"
                      style="background: none; border: 1px solid var(--novelist-border); color: var(--novelist-text-secondary); font-size: 10px;"
                      onclick={() => shortcutsStore.reset(cmdId)}
                      title={t('settings.shortcuts.resetToDefault')}
                    >{t('settings.shortcuts.reset')}</button>
                  {/if}
                </div>
              </div>
            {/each}
          </div>
        </div>
        {/if}

        <div class="mt-4 flex justify-end">
          <button
            class="text-xs px-3 py-1.5 rounded cursor-pointer"
            style="background: var(--novelist-bg-secondary); color: var(--novelist-text-secondary); border: 1px solid var(--novelist-border);"
            onclick={() => shortcutsStore.resetAll()}
          >{t('settings.shortcuts.resetAll')}</button>
        </div>

        <div class="mt-3 text-xs" style="color: var(--novelist-text-secondary);">
          {t('settings.shortcuts.hint')}
        </div>

      {:else if activeSection === 'templates'}
        <h3 class="text-xs font-semibold uppercase tracking-wide mb-4" style="color: var(--novelist-text-secondary);">{t('settings.templates')}</h3>

        {#if !templatesLoaded}
          <p class="text-sm" style="color: var(--novelist-text-secondary);">{t('settings.plugins.loading')}</p>
        {:else}
          <!-- User templates list -->
          {#if userTemplates.length > 0}
            <div class="space-y-2 mb-4">
              {#each userTemplates as tpl}
                <div class="flex items-center justify-between rounded p-3" style="background: var(--novelist-bg-secondary); border: 1px solid var(--novelist-border);">
                  <div>
                    <div class="text-sm font-medium">{tpl.name}</div>
                    <div class="text-xs" style="color: var(--novelist-text-secondary);">
                      {tpl.id}{tpl.description ? ` — ${tpl.description}` : ''}
                    </div>
                  </div>
                  <button
                    class="text-xs px-2 py-1 rounded cursor-pointer"
                    style="background: transparent; color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); border: 1px solid var(--novelist-border); transition: color 0.15s, border-color 0.15s;"
                    onmouseenter={(e) => { (e.target as HTMLElement).style.color = '#e5484d'; (e.target as HTMLElement).style.borderColor = '#e5484d'; }}
                    onmouseleave={(e) => { (e.target as HTMLElement).style.color = ''; (e.target as HTMLElement).style.borderColor = ''; }}
                    onclick={() => handleDeleteTemplate(tpl.id)}
                  >{t('settings.templates.delete')}</button>
                </div>
              {/each}
            </div>
          {:else}
            <div class="text-sm mb-4" style="color: var(--novelist-text-secondary);">
              {t('settings.templates.noTemplates')}
            </div>
          {/if}

          <!-- Save current project as template -->
          {#if projectStore.dirPath}
            <div class="rounded p-3 mb-3" style="background: var(--novelist-bg-secondary); border: 1px solid var(--novelist-border);">
              <div class="text-xs font-semibold mb-2" style="color: var(--novelist-text-secondary); text-transform: uppercase; letter-spacing: 0.05em;">{t('settings.templates.saveFromProject')}</div>
              <div class="flex gap-2">
                <input
                  type="text"
                  class="text-sm px-2 py-1 rounded flex-1"
                  style="background: var(--novelist-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
                  placeholder={t('settings.templates.namePlaceholder')}
                  bind:value={saveTemplateName}
                  onkeydown={(e) => { if (e.key === 'Enter') handleSaveAsTemplate(); }}
                />
                <button
                  class="text-xs px-3 py-1 rounded cursor-pointer"
                  style="background: var(--novelist-accent); color: var(--novelist-on-accent); border: none;"
                  onclick={handleSaveAsTemplate}
                  disabled={savingTemplate || !saveTemplateName.trim()}
                >{savingTemplate ? t('settings.templates.saving') : t('settings.templates.save')}</button>
              </div>
            </div>
          {/if}

          <!-- Import from zip -->
          <div class="mb-3">
            <button
              class="text-sm px-3 py-1.5 rounded cursor-pointer w-full"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              onclick={handleImportTemplateZip}
            >{t('settings.templates.importZip')}</button>
          </div>

          {#if templateError}
            <div class="rounded p-2 mb-2 text-xs" style="background: color-mix(in srgb, var(--novelist-error) 10%, transparent); color: var(--novelist-error); border: 1px solid var(--novelist-error);">
              {templateError}
            </div>
          {/if}

          <div class="mt-3 text-xs" style="color: var(--novelist-text-secondary);">
            {t('settings.templates.hint')}
          </div>
        {/if}

      {:else if activeSection === 'plugins'}
        <div class="flex items-center justify-between mb-4" style="position: relative;">
          <h3 class="text-xs font-semibold uppercase tracking-wide" style="color: var(--novelist-text-secondary);">{t('settings.plugins')}</h3>
          {#if pluginInstallAvailable}
            <button
              class="plugin-add-btn"
              data-testid="plugin-add-btn"
              onclick={(e) => { e.stopPropagation(); pluginAddMenuOpen = !pluginAddMenuOpen; }}
              title={t('settings.plugins.add')}
              aria-label={t('settings.plugins.add')}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M8 3v10M3 8h10" />
              </svg>
            </button>
            {#if pluginAddMenuOpen}
              <!-- svelte-ignore a11y_click_events_have_key_events -->
              <!-- svelte-ignore a11y_no_static_element_interactions -->
              <div class="plugin-add-menu" data-testid="plugin-add-menu" onclick={(e) => e.stopPropagation()}>
                {#if revealAvailable}
                  <button class="plugin-add-menu-item" onclick={openPluginsFolder}>{t('settings.plugins.openFolder')}</button>
                {/if}
                <button class="plugin-add-menu-item" onclick={openScaffoldDialog}>{t('settings.plugins.createFromTemplate')}</button>
              </div>
            {/if}
          {/if}
        </div>

        {#if scaffoldDialogOpen}
          <PluginScaffoldDialog
            existingIds={plugins.map(p => p.id)}
            onCancel={() => scaffoldDialogOpen = false}
            onCreated={onPluginScaffolded}
          />
        {/if}

        <div
          class="rounded text-xs mb-3 px-2 py-1.5"
          style="background: var(--novelist-bg-secondary); color: var(--novelist-text-secondary); border: 1px solid var(--novelist-border);"
        >
          {projectStore.dirPath
            ? t('settings.plugins.scopeProject', { name: projectStore.name })
            : t('settings.plugins.scopeGlobal')}
        </div>

        {#if extensionStore.appReloadRequired}
          <div
            class="rounded text-xs mb-3 px-3 py-2 flex items-center justify-between gap-3"
            style="background: color-mix(in srgb, var(--novelist-accent) 10%, var(--novelist-bg)); color: var(--novelist-text); border: 1px solid color-mix(in srgb, var(--novelist-accent) 40%, var(--novelist-border));"
            data-testid="plugin-app-reload-required"
          >
            <span>{t('settings.plugins.appReloadRequired')}</span>
            <button
              type="button"
              class="shrink-0 rounded px-2.5 py-1 text-xs font-medium cursor-pointer"
              style="background: var(--novelist-accent); color: var(--novelist-on-accent); border: none;"
              onclick={reloadApp}
            >{t('settings.plugins.reloadApp')}</button>
          </div>
        {/if}

        {#if !pluginsLoaded}
          <p class="text-sm" style="color: var(--novelist-text-secondary);">{t('settings.plugins.loading')}</p>
        {:else}
          {#if builtinPlugins.length > 0}
            <div class="text-xs font-semibold mb-2" style="color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); text-transform: uppercase; letter-spacing: 0.05em;">{t('settings.plugins.builtin')}</div>
            <div class="space-y-2 mb-4">
              {#each builtinPlugins as plugin}
                {@render pluginCard(plugin)}
              {/each}
            </div>
          {/if}

          {#if communityPlugins.length > 0}
            <div class="text-xs font-semibold mb-2" style="color: var(--novelist-text-tertiary, var(--novelist-text-secondary)); text-transform: uppercase; letter-spacing: 0.05em;">{t('settings.plugins.community')}</div>
            <div class="space-y-2 mb-4">
              {#each communityPlugins as plugin}
                {@render pluginCard(plugin)}
              {/each}
            </div>
          {/if}

          {#if plugins.length === 0}
            <div class="text-sm" style="color: var(--novelist-text-secondary);">
              <p class="mb-3">{t('settings.plugins.noPlugins')}</p>
            </div>
          {/if}

          {#if !platform.isMobile}
          <div class="rounded p-3 mt-3" style="background: var(--novelist-bg-secondary); border: 1px solid var(--novelist-border);">
            <div class="flex items-center">
              <p class="text-xs font-medium">{t('settings.plugins.createPlugin')}</p>
              <HelpTooltip label={t('settings.plugins.helpTitle')}>
                {#snippet children()}
                  <div class="help-body">
                    <p class="help-title">{t('settings.plugins.helpTitle')}</p>

                    <p class="help-small">{t('settings.plugins.helpIntro')}</p>
                    <pre class="help-code">~/.novelist/plugins/&lt;id&gt;/</pre>

                    <p class="help-small">{t('settings.plugins.helpNeeds')}</p>
                    <ul class="help-list">
                      <li>{t('settings.plugins.helpManifest')}</li>
                      <li>{t('settings.plugins.helpIndex')}</li>
                    </ul>

                    <p class="help-small">{t('settings.plugins.helpLetClaude')}</p>
                    <div class="help-prompt">
                      <code>{t('settings.plugins.helpPrompt')}</code>
                      <button
                        class="help-copy-btn"
                        data-testid="help-copy-btn"
                        onclick={(e) => copyPromptToClipboard(e)}
                      >{copyBtnLabel}</button>
                    </div>
                  </div>
                {/snippet}
              </HelpTooltip>
            </div>
            <p class="text-xs mt-1" style="color: var(--novelist-text-secondary);">
              {t('settings.plugins.pluginPath')} <code style="background: var(--novelist-code-bg); padding: 1px 4px; border-radius: 3px;">~/.novelist/plugins/&lt;id&gt;/</code>
            </p>
            <p class="text-xs mt-1" style="color: var(--novelist-text-secondary);">{t('settings.plugins.aiSuggestion')}</p>
          </div>
          {/if}
        {/if}
      {:else if activeSection === 'image-hosts'}
        <SettingsImageHostsPanel />
      {:else if activeSection === 'publish'}
        <SettingsPublishPanel />
      {:else if activeSection === 'sync'}
          <div class="sync-pane-tabs" role="tablist" aria-label={t('settings.sync')} data-testid="settings-sync-panes">
            {#each SYNC_PANES as pane, index (pane.id)}
              <button
                type="button"
                role="tab"
                class="sync-pane-tab"
                aria-selected={uiStore.syncSettingsPane === pane.id}
                aria-controls={`sync-panel-${pane.id}`}
                id={`sync-tab-${pane.id}`}
                tabindex={uiStore.syncSettingsPane === pane.id ? 0 : -1}
                data-testid={`settings-sync-pane-${pane.id}`}
                onclick={() => { uiStore.syncSettingsPane = pane.id; }}
                onkeydown={(event) => syncPaneKeydown(event, index)}
              >{t(pane.labelKey)}</button>
            {/each}
          </div>

        {#if uiStore.syncSettingsPane === 'account'}
          <div class="sync-group" id="sync-panel-account" role="tabpanel" aria-labelledby="sync-tab-account" data-testid="settings-sync-account">
            <AccountPanel compact={phoneLayout} />
          </div>
        {/if}

        {#if uiStore.syncSettingsPane === 'cloud'}
          <div class="sync-group" id="sync-panel-cloud" role="tabpanel" aria-labelledby="sync-tab-cloud" data-testid="settings-sync-cloud">
            <CloudAccountPanel projectDir={projectStore.dirPath} {onOpenProject} compact={phoneLayout} />
          </div>
        {/if}

        {#if uiStore.syncSettingsPane === 'project'}
        <div id="sync-panel-project" role="tabpanel" aria-labelledby="sync-tab-project">
        <h3 class="text-xs font-semibold uppercase tracking-wide mb-4" style="color: var(--novelist-text-secondary);">{t('settings.sync.webdav')}</h3>

        {#if !projectStore.dirPath}
          <p class="text-sm" style="color: var(--novelist-text-secondary);">{t('settings.sync.openProject')}</p>
        {:else if !syncLoaded}
          {#if syncConfigError}
            <p class="text-xs" role="alert" data-testid="sync-config-error" style="color: var(--novelist-error);">{syncConfigError}</p>
          {:else}
            <p class="text-sm" style="color: var(--novelist-text-secondary);">{t('settings.plugins.loading')}</p>
          {/if}
        {:else}
          <SyncConflicts
            paths={shownSyncConflicts}
            busy={syncResolving || syncInProgress || projectSync.busy}
            onResolve={resolveSyncConflict}
          />
          {#if syncResolutionNotice}
            <p class="text-xs mb-2" role="status">{syncResolutionNotice}</p>
          {/if}
          {#if syncResolutionError}
            <p class="text-xs mb-2" role="alert" style="color: var(--novelist-error);">{syncResolutionError}</p>
          {/if}
          <div class="flex items-center justify-between mb-3">
            <label for="sync-enabled" class="text-sm">{t('settings.sync.enabled')}</label>
            <SettingsSwitch
              id="sync-enabled"
              checked={syncConfig.enabled}
              ariaLabel={t('settings.sync.enabled')}
              onCheckedChange={setSyncEnabled}
            />
          </div>

          {#if syncConfig.cloud_account}
            <p class="text-xs mb-3" data-testid="settings-sync-cloud-managed" style="color: var(--novelist-text-secondary);">{t('settings.sync.cloudAccountManaged')}</p>
          {/if}
          <div class="mb-3">
            <label for="sync-webdav-url" class="text-sm block mb-1">{t('settings.sync.url')}</label>
            <input
              id="sync-webdav-url"
              data-testid="sync-webdav-url"
              type="text"
              class="text-sm px-2 py-1 rounded w-full"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              placeholder="https://dav.example.com"
              value={syncConfig.webdav_url}
              readonly={syncConfig.cloud_account}
              oninput={(e) => { syncConfig.webdav_url = (e.target as HTMLInputElement).value; invalidateSyncTest(); }}
              onblur={saveSyncConfig}
            />
          </div>
          {#if !phoneLayout}{@render syncDirectoryFields()}{/if}

          {#if syncConfigError}
            <p class="text-xs mb-3" role="alert" data-testid="sync-config-error" style="color: var(--novelist-error);">{syncConfigError}</p>
          {/if}
          {#if syncDirectoryNotice}
            <p class="text-xs mb-3" role="status" data-testid="sync-directory-notice" style="color: var(--novelist-text-secondary);">{syncDirectoryNotice}</p>
          {/if}

          <div class="mb-3">
            <label for="sync-username" class="text-sm block mb-1">{t('settings.sync.username')}</label>
            <input
              id="sync-username"
              type="text"
              class="text-sm px-2 py-1 rounded w-full"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              value={syncConfig.username}
              readonly={syncConfig.cloud_account}
              oninput={(e) => { syncConfig.username = (e.target as HTMLInputElement).value; invalidateSyncTest(); }}
              onblur={saveSyncConfig}
            />
          </div>

          <div class="mb-3">
            <label for="sync-password" class="text-sm block mb-1">{t('settings.sync.password')}</label>
            <input
              id="sync-password"
              type="password"
              class="text-sm px-2 py-1 rounded w-full"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              value={syncConfig.password}
              readonly={syncConfig.cloud_account}
              oninput={(e) => { syncConfig.password = (e.target as HTMLInputElement).value; invalidateSyncTest(); }}
              onblur={saveSyncConfig}
            />
          </div>

          {#if !phoneLayout}{@render syncCadenceFields()}{/if}

          <div class="flex gap-2 mb-3">
            <button
              class="text-xs px-3 py-1.5 rounded cursor-pointer"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              onclick={testConnection}
              disabled={syncTestResult === 'testing'}
            >{syncTestResult === 'testing' ? t('settings.sync.testing') : t('settings.sync.testConnection')}</button>
            <button
              class="text-xs px-3 py-1.5 rounded cursor-pointer"
              style="background: var(--novelist-accent); color: var(--novelist-on-accent); border: none;"
              onclick={syncNow}
              disabled={syncInProgress || projectSync.busy}
            >{syncInProgress ? t('settings.sync.syncing') : t('settings.sync.syncNow')}</button>
          </div>

          {#if !phoneLayout}{@render syncConfigTransfer()}{/if}

          {#if syncTestResult === 'success'}
            <div class="text-xs mb-2" style="color: var(--novelist-success);">{t('settings.sync.connectionSuccess')}</div>
          {:else if syncTestResult === 'fail'}
            <div class="text-xs mb-2" style="color: var(--novelist-error);">{t('settings.sync.connectionFailed')}</div>
          {/if}

          {#if shownLastSyncTime}
            <div class="text-xs mb-2" style="color: var(--novelist-text-secondary);">{t('settings.sync.lastSync', { time: shownLastSyncTime })}</div>
          {/if}

          {#if shownSyncErrors.length > 0}
            <div class="rounded p-2 mb-2 text-xs" style="background: color-mix(in srgb, var(--novelist-error) 10%, transparent); color: var(--novelist-error); border: 1px solid var(--novelist-error);">
              {#each shownSyncErrors as err}
                <div>{err}</div>
              {/each}
            </div>
          {/if}



          {#if shownAdoptableProjectId}
            <div class="rounded p-2 mb-2 text-xs flex items-center justify-between gap-3" data-testid="sync-adopt-notice" style="background: color-mix(in srgb, var(--novelist-accent) 10%, var(--novelist-bg)); border: 1px solid color-mix(in srgb, var(--novelist-accent) 40%, var(--novelist-border));">
              <span>{t('settings.sync.adoptPrompt')}</span>
              <button
                type="button"
                class="shrink-0 rounded px-2.5 py-1 text-xs font-medium cursor-pointer"
                style="background: var(--novelist-accent); color: var(--novelist-on-accent); border: none;"
                data-testid="sync-adopt-button"
                disabled={syncInProgress || projectSync.busy}
                onclick={adoptSyncIdentity}
              >{t('settings.sync.adoptButton')}</button>
            </div>
          {/if}

          {#if phoneLayout}
            <details class="sync-advanced" open={!!syncConfigError} data-testid="sync-advanced">
              <summary>{t('settings.sync.advanced')}</summary>
              {@render syncDirectoryFields()}
              {@render syncCadenceFields()}
              {@render syncConfigTransfer()}
              {@render syncPathNote()}
            </details>
          {:else}
            {@render syncPathNote()}
          {/if}
        {/if}
        </div>
        {/if}

      {:else if activeSection.startsWith('plugin:')}
        {@const pluginId = activeSection.slice('plugin:'.length)}
        {@const entry = pluginSettings.get(pluginId)}
        {@const headerLabel = entry?.labelKey ? t(entry.labelKey) : (entry?.label ?? pluginId)}
        <div class="flex items-center gap-3 mb-4">
          <h3 class="text-xs font-semibold uppercase tracking-wide flex-1" style="color: var(--novelist-text-secondary);">
            {headerLabel}
          </h3>
          {#if entry?.panelId}
            <button
              type="button"
              class="text-xs px-2 py-1 rounded cursor-pointer"
              style="border: 1px solid var(--novelist-border); background: var(--novelist-bg-secondary); color: var(--novelist-text);"
              data-testid="open-in-panel-{pluginId}"
              onclick={() => { if (entry?.panelId) { extensionStore.openPanel(entry.panelId); onClose(); } }}
              title={t('settings.plugins.section.openInPanelTooltip')}
            >{t('settings.plugins.section.openInPanel')}</button>
          {/if}
        </div>
        {#if pluginSettingsComponents[pluginId]}
          {@const Comp = pluginSettingsComponents[pluginId]}
          <Comp />
        {:else}
          <div class="text-xs" style="color: var(--novelist-text-secondary);">{t('settings.plugins.section.loading')}</div>
        {/if}
      {/if}
    </div>
    {/if}
    </div>
  </div>
</div>

{#snippet syncDirectoryFields()}
          <div class="mb-3">
            <label for="sync-remote-directory" class="text-sm block mb-1">{t('webdav.directory.label')}</label>
            <input
              id="sync-remote-directory"
              type="text"
              autocapitalize="off"
              autocomplete="off"
              spellcheck="false"
              class="w-full text-sm px-2 py-1 rounded"
              style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
              bind:value={syncDirectoryInput}
              oninput={invalidateSyncTest}
              disabled={syncConfig.cloud_account || syncUseEndpointFolder}
              onblur={saveSyncConfig}
              data-testid="sync-remote-directory"
            />
            <p class="text-xs mt-1" style="color: var(--novelist-text-secondary);">{t('webdav.directory.hint')}</p>
            <label class="text-xs flex items-center gap-2 mt-2">
              <input
                type="checkbox"
                checked={syncUseEndpointFolder}
                disabled={syncConfig.cloud_account}
                onchange={(event) => { syncUseEndpointFolder = event.currentTarget.checked; invalidateSyncTest(); void saveSyncConfig(); }}
                data-testid="sync-use-endpoint-folder"
              />
              <span>{t('webdav.directory.useEndpoint')}</span>
            </label>
            <p class="text-xs mt-2" data-testid="sync-directory-mode" style="color: var(--novelist-text-secondary);">{directoryMode(syncDirectorySelection)}</p>
            {#if syncFolderPreview}
              <p class="text-xs mt-1 break-all" data-testid="sync-directory-preview" style="color: var(--novelist-text-secondary);">
                {t('webdav.directory.finalFolder')} <code>{syncFolderPreview}</code>
              </p>
            {/if}
            <p class="text-xs mt-1" style="color: var(--novelist-text-secondary);">{t('webdav.directory.saveHint')}</p>
          </div>

{/snippet}

{#snippet syncCadenceFields()}
          <!-- Every enabled open project uses the foreground reconciler.
               Keep interval_minutes in stored configs for compatibility. -->
          <div class="mb-3" data-testid="sync-interval-realtime">
            <p class="text-sm">{t('settings.sync.cadence')}</p>
            <p class="text-xs mt-1" style="color: var(--novelist-text-secondary);">{t('settings.sync.realtime')}</p>
          </div>

          <label class="flex items-start gap-2 mb-3 text-xs" for="sync-legacy-acknowledged">
            <input
              id="sync-legacy-acknowledged"
              type="checkbox"
              checked={syncConfig.legacy_remote_acknowledged}
              onchange={(event) => {
                syncConfig.legacy_remote_acknowledged = event.currentTarget.checked;
                void saveSyncConfig();
              }}
            />
            <span>{t('settings.sync.legacyAcknowledged')}</span>
          </label>

{/snippet}

{#snippet syncConfigTransfer()}
          <div class="settings-config-transfer" data-testid="settings-config-transfer">
            <button type="button" class="text-xs px-3 py-1.5 rounded cursor-pointer" onclick={copyConfigToClipboard} aria-busy={configTransferStatus === 'copying'} disabled={configTransferStatus === 'copying' || configTransferStatus === 'pasting'}>
              {configTransferStatus === 'copying' ? t('settings.sync.configWorking') : t('settings.sync.copyConfig')}
            </button>
            <button type="button" class="text-xs px-3 py-1.5 rounded cursor-pointer" onclick={pasteConfigFromClipboard} aria-busy={configTransferStatus === 'pasting'} disabled={configTransferStatus === 'copying' || configTransferStatus === 'pasting'}>
              {configTransferStatus === 'pasting' ? t('settings.sync.configWorking') : t('settings.sync.pasteConfig')}
            </button>
          </div>
          <p class="settings-config-transfer-hint">{t('settings.sync.configHint')}</p>
          {#if configTransferStatus === 'success'}
            <div class="text-xs mb-2" role="status" aria-live="polite" style="color: var(--novelist-success);">{t('settings.sync.configSuccess')}</div>
          {:else if configTransferStatus === 'error'}
            <div class="text-xs mb-2" role="alert" aria-live="assertive" style="color: var(--novelist-error);">{t('settings.sync.configError', { error: configTransferError })}</div>
          {/if}

{/snippet}

{#snippet syncPathNote()}
          <div class="mt-3 text-xs" style="color: var(--novelist-text-secondary);">
            {t('settings.sync.syncPath')}
            {#if syncFolderPreview}
              <code class="break-all" data-testid="sync-final-path" style="background: var(--novelist-code-bg); padding: 1px 4px; border-radius: 3px;">{syncFolderPreview}novelist-sync/&lt;project-id&gt;/</code>
            {/if}
          </div>
{/snippet}

<style>
:global(.settings-search-flash) {
  animation: settings-search-flash 1.4s ease-out;
}
@keyframes settings-search-flash {
  0%, 25% {
    background: color-mix(in srgb, var(--novelist-accent) 22%, transparent);
    border-radius: 6px;
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--novelist-accent) 18%, transparent);
  }
  100% {
    background: transparent;
    box-shadow: 0 0 0 0 transparent;
  }
}
.settings-dialog {
  max-width: 680px;
  height: 520px;
  border: 1px solid var(--novelist-border);
}
.settings-nav {
  width: 160px;
  border-right: 1px solid var(--novelist-border);
  background: var(--novelist-bg-secondary);
  border-radius: 8px 0 0 8px;
}

/* Mobile / phone-narrow windows: follow the visual viewport so no part of
   Settings sits under the on-screen keyboard. */
.settings-overlay-touch {
  top: var(--novelist-vv-top, 0px);
  bottom: auto;
  height: var(--novelist-vv-height, 100dvh);
}
.settings-dialog-touch .settings-nav,
.settings-dialog-touch .settings-content {
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
}

/* Tablets keep the two-column dialog, clamped to the visible viewport. */
.settings-dialog-mobile:not(.settings-dialog-phone) {
  max-width: min(820px, calc(100vw - 32px));
  height: min(640px, 100%);
}
:global(html[data-mobile='true']:not([data-layout='phone'])) .settings-overlay-touch {
  padding: var(--novelist-dialog-inset);
}
.settings-dialog-mobile:not(.settings-dialog-phone) .settings-nav {
  width: 190px;
}
.settings-dialog-mobile .settings-nav-item,
.settings-dialog-mobile .settings-row-label,
.settings-dialog-mobile .settings-group-title {
  font-size: 16px;
}

/* Phone: full-screen sheet, section list → section page. */
.sync-group {
  margin-bottom: 1.25rem;
  padding-bottom: 1.25rem;
  border-bottom: 1px solid var(--novelist-border);
}
.settings-dialog-phone .sync-group {
  margin-bottom: 0;
  padding-bottom: 0;
  border-bottom: none;
}
.sync-pane-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 2px;
  padding: 2px;
  margin-bottom: 1rem;
  border-radius: 0.5rem;
  background: var(--novelist-bg-secondary);
  border: 1px solid var(--novelist-border);
}
.sync-pane-tab {
  min-height: 2.25rem;
  padding: 0.25rem 0.5rem;
  border: none;
  border-radius: 0.375rem;
  background: transparent;
  color: var(--novelist-text-secondary);
  font-size: 0.8125rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  /* Skip the global 0.3s theme fade so the selected segment switches instantly. */
  transition: none;
}
.sync-pane-tab[aria-selected="true"] {
  background: var(--novelist-bg);
  color: var(--novelist-accent);
  font-weight: 600;
  box-shadow: 0 0 0 1px var(--novelist-border), 0 1px 2px rgb(0 0 0 / 0.08);
}
.sync-advanced {
  margin-top: 0.75rem;
  padding-top: 0.75rem;
  border-top: 1px solid var(--novelist-border);
}
.sync-advanced > summary {
  cursor: pointer;
  font-size: 0.8125rem;
  color: var(--novelist-text-secondary);
  padding: 0.25rem 0 0.75rem;
}
.settings-dialog-phone {
  max-width: none;
  height: 100%;
  border: none;
  border-radius: 0;
  box-shadow: none;
  padding-top: var(--novelist-safe-top, 0px);
  padding-left: env(safe-area-inset-left, 0px);
  padding-right: env(safe-area-inset-right, 0px);
}
.settings-phone-header {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  gap: 4px;
  min-height: 52px;
  padding: 4px;
  border-bottom: 1px solid var(--novelist-border);
}
.settings-phone-title {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: center;
  color: var(--novelist-text);
  font-size: 1rem;
  font-weight: 600;
}
.settings-phone-icon-btn,
.settings-phone-icon-spacer {
  flex: 0 0 auto;
  width: var(--novelist-touch-target);
  height: var(--novelist-touch-target);
}
.settings-phone-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--novelist-text);
  cursor: pointer;
}
.settings-phone-icon-btn:active {
  background: var(--novelist-sidebar-hover);
}
.settings-dialog-phone .settings-nav {
  flex: 1 1 auto;
  width: 100%;
  min-height: 0;
  border-right: none;
  border-radius: 0;
  background: var(--novelist-bg);
  padding-bottom: calc(12px + env(safe-area-inset-bottom, 0px));
}
.settings-dialog-phone .settings-nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 48px;
  font-size: 1rem;
  box-shadow: inset 0 -1px 0 var(--novelist-border);
}
.settings-nav-chevron {
  color: var(--novelist-text-secondary);
  font-size: 1.25rem;
  line-height: 1;
}
.settings-dialog-phone .settings-content {
  padding-left: 16px;
  padding-right: 16px;
  padding-bottom: calc(24px + env(safe-area-inset-bottom, 0px));
}
.settings-dialog-phone .settings-row {
  flex-wrap: wrap;
  gap: 8px 16px;
}
.settings-dialog-phone .settings-control-wide {
  max-width: 100%;
}
.settings-dialog-phone .settings-range-control {
  flex: 1 1 200px;
  justify-content: flex-end;
  min-width: 0;
}
.settings-dialog-phone .settings-range-control input[type="range"] {
  flex: 1 1 auto;
  width: auto;
  min-width: 0;
}
.settings-dialog-phone .settings-inline-controls {
  flex-wrap: wrap;
}
.settings-dialog-phone .settings-inline-controls > input,
.settings-dialog-phone .settings-inline-controls > select {
  flex: 1 1 100%;
  min-width: 0;
}

/* iOS zooms into focused fields smaller than 16px. */
.settings-dialog-mobile :global(input:not([type='checkbox']):not([type='radio']):not([type='range'])),
.settings-dialog-mobile :global(select),
.settings-dialog-mobile :global(textarea) {
  font-size: 16px;
}

@media (pointer: coarse) {
  .settings-dialog-touch :global(button:not(.settings-theme-delete)) {
    min-width: var(--novelist-touch-target);
    min-height: var(--novelist-touch-target);
  }
  .settings-dialog-touch :global(select),
  .settings-dialog-touch :global(input:not([type='checkbox']):not([type='radio'])) {
    min-height: var(--novelist-touch-target);
  }
  .settings-dialog-touch :global(input[type='checkbox']),
  .settings-dialog-touch :global(input[type='radio']) {
    flex-shrink: 0;
    width: 22px;
    height: 22px;
  }
  .settings-dialog-touch .settings-row {
    min-height: var(--novelist-touch-target);
  }
  .settings-dialog-touch .settings-shortcut-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: var(--novelist-touch-target);
    min-height: var(--novelist-touch-target);
  }
  /* Keep the small visual badge; widen only the hit area. */
  .settings-dialog-touch .settings-theme-delete::after {
    content: '';
    position: absolute;
    inset: -13px;
  }
  .settings-dialog-touch .plugin-add-menu {
    top: 48px;
  }
}

.settings-group {
  padding: 14px 0;
  border-top: 1px solid var(--novelist-border);
}
.settings-group:first-of-type {
  padding-top: 0;
  border-top: none;
}
.settings-group-title {
  margin: 0 0 10px;
  color: var(--novelist-text);
  font-size: 0.8rem;
  font-weight: 650;
}
.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  min-height: 34px;
  margin-bottom: 8px;
}
.settings-row-label {
  min-width: 0;
  color: var(--novelist-text);
  font-size: 0.875rem;
}
.settings-control {
  min-height: 30px;
  padding: 4px 8px;
  border: 1px solid var(--novelist-border);
  border-radius: 5px;
  background: var(--novelist-bg-secondary);
  color: var(--novelist-text);
  font-size: 0.875rem;
}
.settings-control-wide {
  max-width: 220px;
}
.settings-number-control {
  width: 76px;
}
.settings-range-control {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 220px;
}
.settings-range-control input[type="range"] {
  width: 130px;
  accent-color: var(--novelist-accent);
}
.settings-preview {
  margin-top: 10px;
  padding: 12px;
  border: 1px solid var(--novelist-border);
  border-radius: 6px;
  background: var(--novelist-bg-secondary);
  color: var(--novelist-text);
}
.plugin-add-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--novelist-text-tertiary, var(--novelist-text-secondary));
  cursor: pointer;
  transition: background 100ms, color 100ms;
}
.plugin-add-btn:hover {
  background: var(--novelist-sidebar-hover);
  color: var(--novelist-accent);
}
.plugin-add-menu {
  position: absolute;
  top: 28px;
  right: 0;
  z-index: 30;
  min-width: 180px;
  padding: 4px;
  border-radius: 8px;
  background: var(--novelist-bg);
  border: 1px solid var(--novelist-border);
  box-shadow: 0 4px 16px rgba(0,0,0,0.12);
}
.plugin-add-menu-item {
  display: block;
  width: 100%;
  padding: 6px 12px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--novelist-text);
  font-size: 0.78rem;
  text-align: left;
  cursor: pointer;
}
.plugin-add-menu-item:hover { background: var(--novelist-sidebar-hover); }

.help-body { max-width: 340px; }
.help-title { font-weight: 600; margin-bottom: 6px; }
.help-small {
  font-size: 0.72rem;
  color: var(--novelist-text-secondary);
  margin-top: 8px;
  margin-bottom: 2px;
}
.help-code {
  margin: 0;
  padding: 4px 6px;
  background: var(--novelist-code-bg, var(--novelist-bg-secondary));
  border-radius: 4px;
  font-size: 0.72rem;
  overflow-x: auto;
}
.help-list {
  margin: 4px 0 0 16px;
  padding: 0;
  list-style: disc;
}
.help-list li { font-size: 0.72rem; margin: 2px 0; }
.help-prompt {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  background: var(--novelist-code-bg, var(--novelist-bg-secondary));
  border-radius: 4px;
  font-size: 0.72rem;
}
.help-prompt code { flex: 1; font-family: inherit; }
.help-copy-btn {
  padding: 2px 8px;
  border: 1px solid var(--novelist-border);
  border-radius: 4px;
  background: transparent;
  color: var(--novelist-text);
  font-size: 0.7rem;
  cursor: pointer;
}
.help-copy-btn:hover { border-color: var(--novelist-accent); color: var(--novelist-accent); }
.settings-config-transfer {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
  padding: 10px;
  border: 1px solid var(--novelist-border);
  border-radius: 8px;
  background: color-mix(in srgb, var(--novelist-bg-secondary) 72%, transparent);
}
.settings-config-transfer-hint {
  margin: -4px 0 12px;
  color: var(--novelist-text-secondary);
  font-size: 0.72rem;
  line-height: 1.45;
}
.settings-config-transfer button {
  border: 1px solid var(--novelist-border);
  background: var(--novelist-bg-secondary);
  color: var(--novelist-text);
}
.settings-config-transfer button:hover:not(:disabled) {
  border-color: var(--novelist-accent);
  color: var(--novelist-accent);
}
@media (pointer: coarse) {
  .settings-config-transfer button {
    flex: 1 1 180px;
    min-height: var(--novelist-touch-target);
  }
}
</style>
