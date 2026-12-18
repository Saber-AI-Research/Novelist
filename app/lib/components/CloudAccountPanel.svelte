<script lang="ts">
  import { onMount } from 'svelte';
  import { invoke } from '@tauri-apps/api/core';
  import { open as openDialog } from '@tauri-apps/plugin-dialog';
  import {
    commands,
    type CloudAccountStatus,
    type CloudAccountSummary,
    type CloudProject,
    type CloudProjectBinding,
    type ConflictResolution,
    type LocalSyncProject,
    type SyncStatus,
  } from '$lib/ipc/commands';
  import { platform } from '$lib/stores/platform.svelte';
  import { nonConflictErrors, syncedCleanly } from '$lib/services/cloud-sync-status';
  import { formatSyncError, formatSyncErrors } from '$lib/utils/sync-error';
  import {
    DEFAULT_WEBDAV_DIRECTORY,
    normalizeWebdavDirectory,
    rememberWebdavDirectory,
    rememberedWebdavDirectory,
    webdavDirectoryUrl,
  } from '$lib/services/webdav-directory';
  import { t } from '$lib/i18n';
  import { syncCurrentProject, resolveProjectSyncConflict } from '$lib/services/project-sync';
  import { projectSync } from '$lib/stores/project-sync.svelte';
  import SyncConflicts from './SyncConflicts.svelte';
  import CloudProjectList from './CloudProjectList.svelte';

  interface Props {
    /** Open project to link and sync; `null` when none is open. */
    projectDir?: string | null;
    /** Absolute project folder to open after a download (or for an existing copy). */
    onOpenProject?: (path: string) => void;
    /** Phone portrait: hide long explanations and fold the folder choice away. */
    compact?: boolean;
  }

  let { projectDir = null, onOpenProject, compact = false }: Props = $props();

  const INTERVALS = [15, 30, 60, 120] as const;

  // ── account ──
  let account = $state<CloudAccountSummary | null>(null);
  let connection = $state<CloudAccountStatus | null>(null);
  let checking = $state(false);
  let encryption = $state<{ enabled: boolean; locked?: boolean; mode?: 'password' | 'legacy' | null; remembered?: boolean } | null>(null);
  let encryptionBusy = $state(false);
  let encryptionForm = $state<'enable' | 'unlock' | null>(null);
  let encryptionPassword = $state('');
  let rememberEncryption = $state(true);
  let encryptionError = $state<string | null>(null);
  async function loadEncryption() {
    try { encryption = await invoke('project_encryption_status'); }
    catch (error) { accountError = readableError(error instanceof Error ? error.message : String(error)); }
  }
  async function submitEncryption(event: SubmitEvent) {
    event.preventDefault();
    if (encryptionBusy || !encryptionPassword) return;
    encryptionBusy = true;
    encryptionError = null;
    try {
      encryption = await invoke(encryptionForm === 'enable'
        ? 'enable_project_encryption_with_password' : 'unlock_project_encryption', {
        value: encryptionPassword, remember: rememberEncryption,
      });
      encryptionPassword = '';
      encryptionForm = null;
      accountError = null;
      projects = [];
      await loadProjects();
      window.dispatchEvent(new CustomEvent('novelist-webdav-connection-changed'));
    } catch (error) {
      const message = String(error);
      encryptionError = t(message.includes('password_length') ? 'cloud.encryption.passwordLength'
        : message.includes('already_configured') ? 'cloud.encryption.alreadyConfigured'
        : message.includes('legacy_key_required') ? 'cloud.encryption.legacySetupRequired'
        : message.includes('password_required') ? 'cloud.encryption.needsPasswordLocked'
        : message.includes('password_invalid') ? 'cloud.encryption.passwordInvalid'
        : 'cloud.encryption.unlockFailed');
    }
    finally { encryptionBusy = false; }
  }
  let endpoint = $state('');
  let username = $state('');
  let password = $state('');
  let remoteDirectory = $state(DEFAULT_WEBDAV_DIRECTORY);
  let useEndpointFolder = $state(false);
  let connecting = $state(false);
  let accountError = $state<string | null>(null);
  let confirmingDisconnect = $state(false);
  let disconnecting = $state(false);
  let notice = $state<string | null>(null);

  // ── this project ──
  let binding = $state<CloudProjectBinding | null>(null);
  let bindingFor: string | null = null;
  let interval = $state(30);
  let linking = $state(false);
  let syncing = $state(false);
  let localSyncStatus = $state<SyncStatus | null>(null);
  const syncStatus = $derived(projectSync.projectDir === projectDir && binding?.linked
    ? projectSync.lastStatus : localSyncStatus);
  let projectError = $state<string | null>(null);
  let resolving = $state<string | null>(null);

  // ── cloud projects ──
  let projects = $state<CloudProject[]>([]);
  let listed = $state(false);
  let listing = $state(false);
  let listError = $state<string | null>(null);
  let truncated = $state(false);
  let skipped = $state(0);
  /** Remote project folders in the whole server listing (all pages). */
  let remoteTotal = $state(0);
  let nextOffset = 0;
  let localProjects = $state<LocalSyncProject[]>([]);
  let localParent = $state<string | null>(null);
  let downloading = $state<string | null>(null);

  const connected = $derived(account?.connected === true);

  // Reconnecting must keep the folder this account used before; projects
  // linked to it are matched by endpoint, user and folder.
  let directoryTouched = false;
  let directoryAutofilled = false;
  $effect(() => {
    if (connected || directoryTouched) return;
    const remembered = rememberedWebdavDirectory(endpoint, username);
    if (remembered === null) {
      // Typed a different account after an autofill: back to the default.
      if (!directoryAutofilled) return;
      directoryAutofilled = false;
      useEndpointFolder = false;
      remoteDirectory = DEFAULT_WEBDAV_DIRECTORY;
      return;
    }
    directoryAutofilled = true;
    useEndpointFolder = remembered === '';
    remoteDirectory = remembered === '' ? DEFAULT_WEBDAV_DIRECTORY : remembered;
  });

  function rememberAccount(summary: CloudAccountSummary) {
    if (summary.connected && summary.endpoint && summary.username && summary.remote_directory !== null) {
      rememberWebdavDirectory(summary.endpoint, summary.username, summary.remote_directory);
    }
  }
  const selectedDirectory = $derived(useEndpointFolder ? '' : remoteDirectory.trim() || null);
  const selectedFolder = $derived(selectedDirectory === null ? null : webdavDirectoryUrl(endpoint, selectedDirectory));

  function directoryMode(directory: string | null): string {
    return t(directory === '' ? 'webdav.directory.modeEndpoint' : directory === DEFAULT_WEBDAV_DIRECTORY ? 'webdav.directory.modeDefault' : 'webdav.directory.modeCustom');
  }

  /** Problems other than the per-file conflicts listed separately. */
  const otherErrors = $derived(formatSyncErrors(nonConflictErrors(syncStatus), t));
  const problemCount = $derived(otherErrors.length + (syncStatus?.conflicts.length ?? 0));
  const synced = $derived(syncedCleanly(syncStatus));

  function readableError(error: string): string {
    if (error.includes('account_secure_storage_unavailable')) {
      return t('account.error.account_secure_storage_unavailable');
    }
    return formatSyncError(error, t);
  }

  function announceSyncConfig(dir: string) {
    window.dispatchEvent(new CustomEvent('novelist-sync-config-changed', { detail: { projectDir: dir } }));
  }

  function formatTime(iso: string | null): string {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function projectLabel(project: CloudProject): string {
    return project.name ?? t('cloud.projects.untitled', { id: project.project_id.slice(0, 8) });
  }

  onMount(() => {
    const refresh = () => {
      connection = null;
      accountError = null;
      projects = [];
      listed = false;
      void loadAccount();
      if (projectDir) void loadBinding(projectDir);
    };
    void loadAccount();
    window.addEventListener('novelist-webdav-connection-changed', refresh);
    return () => window.removeEventListener('novelist-webdav-connection-changed', refresh);
  });

  async function loadAccount() {
    const result = await commands.getCloudAccount();
    if (result.status === 'error') {
      accountError = readableError(result.error);
      return;
    }
    account = result.data;
    rememberAccount(result.data);
    if (result.data.connected) {
      void loadEncryption();
      void checkConnection();
      void loadProjects();
    }
  }

  async function checkConnection() {
    checking = true;
    const result = await commands.checkCloudAccount();
    checking = false;
    if (result.status === 'ok') {
      connection = result.data;
      account = result.data.account;
    } else {
      connection = null;
      accountError = readableError(result.error);
    }
  }

  async function connect(event: SubmitEvent) {
    event.preventDefault();
    if (connecting) return;
    accountError = null;
    let directory: string;
    try {
      if (!useEndpointFolder && !remoteDirectory.trim()) throw new Error('empty_directory');
      directory = normalizeWebdavDirectory(useEndpointFolder ? '' : remoteDirectory);
    } catch {
      accountError = t('webdav.directory.invalid');
      return;
    }
    connecting = true;
    notice = null;
    const result = await commands.connectCloudAccount(endpoint, username, password, directory);
    connecting = false;
    if (result.status === 'error') {
      accountError = readableError(result.error);
      return;
    }
    // The password now lives only in the device vault.
    password = '';
    account = result.data;
    rememberAccount(result.data);
    directoryTouched = false;
    connection = { account: result.data, state: 'online', message: null };
    await loadEncryption();
    if (projectDir) await loadBinding(projectDir);
    await loadProjects();
  }

  async function disconnect() {
    if (disconnecting) return;
    disconnecting = true;
    accountError = null;
    const result = await commands.disconnectCloudAccount();
    disconnecting = false;
    confirmingDisconnect = false;
    if (result.status === 'error') {
      accountError = readableError(result.error);
      return;
    }
    notice = t('cloud.account.disconnected', { count: result.data.unlinked_projects });
    // Prefill the form with the account just disconnected, folder included.
    if (account?.endpoint) endpoint = account.endpoint;
    if (account?.username) username = account.username;
    if (account?.remote_directory != null) {
      useEndpointFolder = account.remote_directory === '';
      remoteDirectory = account.remote_directory || DEFAULT_WEBDAV_DIRECTORY;
    }
    directoryTouched = false;
    account = { ...(account as CloudAccountSummary), connected: false, endpoint: null, remote_directory: null, host: null, username: null, connected_at: null };
    connection = null;
    projects = [];
    listed = false;
    localSyncStatus = null;
    if (projectSync.projectDir === projectDir) projectSync.lastStatus = null;
    if (projectDir) {
      announceSyncConfig(projectDir);
      await loadBinding(projectDir);
    }
  }

  // ── this project ──

  $effect(() => {
    const dir = projectDir;
    binding = null;
    localSyncStatus = null;
    projectError = null;
    if (dir) void loadBinding(dir);
  });

  async function loadBinding(dir: string) {
    bindingFor = dir;
    const result = await commands.getCloudProjectBinding(dir);
    if (bindingFor !== dir) return;
    if (result.status === 'error') {
      projectError = readableError(result.error);
      return;
    }
    binding = result.data;
    if (INTERVALS.includes(result.data.interval_minutes as (typeof INTERVALS)[number])) {
      interval = result.data.interval_minutes;
    }
  }

  async function link() {
    const dir = projectDir;
    if (!dir || linking) return;
    linking = true;
    projectError = null;
    const result = await commands.bindCloudProject(dir, interval);
    linking = false;
    if (projectDir !== dir) return;
    if (result.status === 'error') {
      projectError = readableError(result.error);
      return;
    }
    binding = result.data;
    announceSyncConfig(dir);
    await runSync();
    // The first sync creates the remote project; show it in the cloud list.
    if (projectDir === dir && syncStatus) await loadProjects();
  }

  async function unlink() {
    const dir = projectDir;
    if (!dir || linking) return;
    linking = true;
    projectError = null;
    const result = await commands.unbindCloudProject(dir);
    linking = false;
    if (projectDir !== dir) return;
    if (result.status === 'error') {
      projectError = readableError(result.error);
      return;
    }
    binding = result.data;
    localSyncStatus = null;
    if (projectSync.projectDir === dir) projectSync.lastStatus = null;
    announceSyncConfig(dir);
  }

  async function runSync() {
    const dir = projectDir;
    if (!dir || syncing || projectSync.busy) return;
    syncing = true;
    projectError = null;
    await syncCurrentProject({ onResult(status) {
      if (projectDir !== dir) return;
      localSyncStatus = status;
      if (binding && status.last_sync) binding = { ...binding, last_sync: status.last_sync };
    } });
    syncing = false;
  }

  async function resolve(path: string, resolution: ConflictResolution) {
    const dir = projectDir;
    if (!dir || resolving) return;
    resolving = path;
    projectError = null;
    notice = null;
    try {
      const copy = await resolveProjectSyncConflict(dir, path, resolution);
      if (projectDir !== dir) return;
      if (copy) notice = t('cloud.conflict.copySaved', { path: copy });
      // Re-sync so the list reflects what is still unresolved.
      await runSync();
    } catch (error) {
      if (projectDir === dir) projectError = readableError(error instanceof Error ? error.message : String(error));
    } finally {
      resolving = null;
    }
  }

  // ── cloud projects ──

  async function loadProjects() {
    if (listing) return;
    listing = true;
    listError = null;
    const result = await commands.listCloudProjects(null);
    listing = false;
    listed = true;
    if (result.status === 'error') {
      listError = readableError(result.error);
      return;
    }
    projects = result.data.projects;
    truncated = result.data.truncated;
    skipped = result.data.skipped;
    remoteTotal = result.data.total;
    nextOffset = result.data.offset + result.data.projects.length + result.data.skipped;
    localProjects = result.data.local_projects;
    localParent = result.data.local_parent;
  }

  /** The server listing is described in pages of 200; append the next one. */
  async function loadMoreProjects() {
    if (listing || !truncated) return;
    listing = true;
    listError = null;
    const result = await commands.listCloudProjects(nextOffset);
    listing = false;
    if (result.status === 'error') {
      listError = readableError(result.error);
      return;
    }
    const seen = new Set(projects.map((project) => project.project_id));
    projects = [...projects, ...result.data.projects.filter((project) => !seen.has(project.project_id))];
    truncated = result.data.truncated;
    skipped += result.data.skipped;
    remoteTotal = result.data.total;
    nextOffset = result.data.offset + result.data.projects.length + result.data.skipped;
  }

  async function download(project: CloudProject) {
    if (downloading) return;
    let parentDir: string | null = null;
    if (!platform.isMobile) {
      // Desktop has no project library: the user picks where the folder goes.
      const picked = await openDialog({ directory: true, title: t('cloud.projects.chooseFolder') });
      if (typeof picked !== 'string') return;
      parentDir = picked;
    }
    downloading = project.project_id;
    listError = null;
    const result = await commands.downloadCloudProject(project.project_id, parentDir);
    downloading = null;
    if (result.status === 'error') {
      listError = readableError(result.error);
      return;
    }
    announceSyncConfig(result.data.project_dir);
    if (platform.isMobile) {
      projects = projects.map((candidate) => candidate.project_id === project.project_id
        ? { ...candidate, local_project_dir: result.data.project_dir }
        : candidate);
    }
    onOpenProject?.(result.data.project_dir);
  }
</script>

<section class="cloud-panel" class:compact data-testid="cloud-account-panel" aria-labelledby="cloud-account-title">
  <h3 id="cloud-account-title" class="text-xs font-semibold uppercase tracking-wide mb-2" style="color: var(--novelist-text-secondary);">
    {t('cloud.title')}
  </h3>
  <p class="text-xs mb-3 hint verbose">{t('cloud.intro')}</p>

  {#if notice}
    <p class="text-xs mb-3 notice" role="status" data-testid="cloud-notice">{notice}</p>
  {/if}

  {#if encryption?.locked}{@render encryptionOptions()}{/if}

  {#if account === null && !accountError}
    <p class="text-sm hint">{t('cloud.loading')}</p>
  {:else if !connected}
    <form class="cloud-form" onsubmit={connect} data-testid="cloud-connect-form">
      <label class="field">
        <span class="text-sm">{t('cloud.account.endpoint')}</span>
        <input
          type="url"
          inputmode="url"
          autocapitalize="off"
          autocomplete="url"
          spellcheck="false"
          required
          placeholder="https://cloud.example.com/remote.php/dav/files/me/"
          bind:value={endpoint}
          data-testid="cloud-endpoint"
        />
        <span class="text-xs hint">{t('cloud.account.endpointHint')}</span>
      </label>
      {#if !compact}
        {@render folderFields()}
      {/if}
      <label class="field">
        <span class="text-sm">{t('cloud.account.username')}</span>
        <input
          type="text"
          autocapitalize="off"
          autocomplete="username"
          spellcheck="false"
          required
          bind:value={username}
          data-testid="cloud-username"
        />
      </label>
      <label class="field">
        <span class="text-sm">{t('cloud.account.appPassword')}</span>
        <input
          type="password"
          autocomplete="off"
          required
          bind:value={password}
          data-testid="cloud-password"
        />
        <span class="text-xs hint">{t('cloud.account.appPasswordHint')}</span>
      </label>
      {#if compact}
        <details class="folder-options" data-testid="cloud-folder-options">
          <summary class="text-xs">{t('webdav.directory.advanced')}</summary>
          <div class="cloud-form mt-2">
            {@render folderFields()}
          </div>
        </details>
      {/if}
      <button type="submit" class="primary" disabled={connecting} data-testid="cloud-connect">
        {connecting ? t('cloud.account.connecting') : t('cloud.account.connect')}
      </button>
    </form>
  {:else if account}
    <div class="card" data-testid="cloud-account-card">
      <div class="card-row">
        <div class="min-w-0">
          <div class="text-sm font-medium truncate" data-testid="cloud-account-identity">
            {t('cloud.account.identity', { user: account.username ?? '', host: account.host ?? '' })}
          </div>
          <div class="text-xs hint path" data-testid="cloud-account-folder">
            <div class="verbose">{directoryMode(account.remote_directory ?? '')}</div>
            <div>{t('webdav.directory.finalFolder')} <code>{webdavDirectoryUrl(account.endpoint ?? '', account.remote_directory ?? '') ?? ''}</code></div>
          </div>
        </div>
        <span
          class="badge"
          class:ok={connection?.state === 'online'}
          class:bad={connection !== null && connection.state !== 'online'}
          data-testid="cloud-connection-state"
        >
          {checking ? t('cloud.state.checking') : t(`cloud.state.${connection?.state ?? 'unknown'}`)}
        </span>
      </div>
      {#if connection?.message}
        <p class="text-xs mt-2 error" role="alert">{readableError(connection.message)}</p>
      {/if}
      <p class="text-xs mt-2 hint verbose">
        {account.credential_storage === 'system_keychain' ? t('cloud.account.storedKeychain') : t('cloud.account.storedFile')}
      </p>
      <div class="actions mt-2">
        <button type="button" onclick={checkConnection} disabled={checking} data-testid="cloud-check">
          {t('cloud.account.check')}
        </button>
        {#if confirmingDisconnect}
          <div class="confirm" role="alertdialog" aria-labelledby="cloud-disconnect-question">
            <p id="cloud-disconnect-question" class="text-xs">{t('cloud.account.disconnectConfirm')}</p>
            <div class="actions">
              <button type="button" class="danger" onclick={disconnect} disabled={disconnecting} data-testid="cloud-disconnect-confirm">
                {t('cloud.account.disconnect')}
              </button>
              <button type="button" onclick={() => { confirmingDisconnect = false; }} disabled={disconnecting}>
                {t('cloud.cancel')}
              </button>
            </div>
          </div>
        {:else}
          <button type="button" onclick={() => { confirmingDisconnect = true; }} data-testid="cloud-disconnect">
            {t('cloud.account.disconnect')}
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if accountError}
    <p class="text-xs mt-2 error" role="alert" data-testid="cloud-account-error">{accountError}</p>
  {/if}

  {#if connected}
    <div class="block" data-testid="cloud-this-project">
      <h4 class="text-sm font-medium mb-2">{t('cloud.project.title')}</h4>
      {#if !projectDir}
        <p class="text-xs hint">{t('cloud.project.none')}</p>
      {:else if binding}
        {#if binding.other_account}
          <p class="text-xs mb-2 error">{t('cloud.project.otherAccount')}</p>
        {:else if binding.custom_webdav && !binding.linked}
          <p class="text-xs mb-2 hint">{t('cloud.project.customWebdav')}</p>
        {/if}
        {#if binding.linked && !binding.other_account}
          <p class="text-xs mb-2 hint path" data-testid="cloud-project-sync-path">
            {#if encryption?.enabled}
              {t('cloud.encryption.remoteHint')}
            {:else}
            {t('webdav.directory.syncPath')} <code>{webdavDirectoryUrl(account?.endpoint ?? '', account?.remote_directory ?? '') ?? ''}novelist-sync/&lt;project-id&gt;/</code>
            {/if}
          </p>
        {/if}
        <div class="actions">
          {#if binding.linked && binding.enabled}
            <button type="button" class="primary" onclick={runSync} disabled={syncing || projectSync.busy} data-testid="cloud-sync-now">
              {syncing ? t('cloud.project.syncing') : t('cloud.project.syncNow')}
            </button>
            <button type="button" onclick={unlink} disabled={linking || syncing} data-testid="cloud-unlink">
              {t('cloud.project.unlink')}
            </button>
          {:else}
            <button type="button" class="primary" onclick={link} disabled={linking} data-testid="cloud-link">
              {t('cloud.project.link')}
            </button>
          {/if}
          <p class="text-xs hint verbose" data-testid="cloud-realtime-hint">{t('cloud.project.realtime')}</p>
        </div>

        <!-- While syncing, the button itself reads "syncing"; no second line. -->
        {#if !syncing}
          {#if synced && syncStatus}
            <p class="text-xs mt-2 ok-text" role="status" data-testid="cloud-sync-ok">
              {t('cloud.project.synced', { time: formatTime(syncStatus.last_sync), up: syncStatus.files_uploaded, down: syncStatus.files_downloaded })}
            </p>
          {:else if syncStatus && problemCount > 0}
            <p class="text-xs mt-2 error" role="alert" data-testid="cloud-sync-problems">
              {t('cloud.project.problems', { count: problemCount })}
            </p>
          {:else if binding.linked && binding.last_sync}
            <p class="text-xs mt-2 hint">{t('cloud.project.lastSync', { time: formatTime(binding.last_sync) })}</p>
          {/if}
        {/if}

        {#if otherErrors.length > 0}
          <ul class="text-xs mt-1 error list" data-testid="cloud-sync-errors">
            {#each otherErrors as error, index (index)}
              <li>{error}</li>
            {/each}
          </ul>
        {/if}

        <SyncConflicts
          paths={syncStatus?.conflicts ?? []}
          busy={resolving !== null || projectSync.busy || syncing}
          testId="cloud-conflicts"
          rowTestId="cloud-conflict"
          onResolve={resolve}
        />
      {/if}
      {#if projectError}
        <p class="text-xs mt-2 error" role="alert" data-testid="cloud-project-error">{projectError}</p>
      {/if}
    </div>

    <div class="block" data-testid="cloud-projects">
      <div class="card-row mb-2">
        <h4 class="text-sm font-medium">{t('cloud.projects.title')}</h4>
        <button type="button" onclick={loadProjects} disabled={listing} data-testid="cloud-projects-refresh">
          {listing ? t('cloud.projects.loading') : t('cloud.projects.refresh')}
        </button>
      </div>
      {#if listed && projects.length === 0 && !listError}
        <p class="text-xs hint">{t('cloud.projects.empty')}</p>
      {/if}
      {#if listed}
        <CloudProjectList
          {projects}
          {localProjects}
          {localParent}
          {downloading}
          {projectLabel}
          onDownload={download}
          onOpen={onOpenProject}
        />
      {/if}
      {#if truncated}
        <div class="actions mt-2" data-testid="cloud-projects-partial">
          <p class="text-xs hint">{t('cloud.projects.partial', { shown: projects.length + skipped, total: remoteTotal })}</p>
          <button type="button" onclick={loadMoreProjects} disabled={listing} data-testid="cloud-projects-load-more">
            {listing ? t('cloud.projects.loading') : t('cloud.projects.loadMore')}
          </button>
        </div>
      {/if}
      {#if skipped > 0}
        <p class="text-xs mt-1 hint">{t('cloud.projects.skipped', { count: skipped })}</p>
      {/if}
      {#if listError}
        <p class="text-xs mt-2 error" role="alert" data-testid="cloud-projects-error">{listError}</p>
      {/if}
    </div>
    {#if !encryption?.locked}{@render encryptionOptions()}{/if}
  {/if}
</section>

{#snippet encryptionOptions()}
  {#if connected && encryption}
    <section class="encryption-options" data-testid="project-encryption" aria-label={t('cloud.encryption.title')}>
      <div class="encryption-heading">
        <h4>{t('cloud.encryption.title')}</h4>
        <span class:encryption-locked={encryption.locked} data-testid="project-encryption-state">
          {t(!encryption.enabled ? 'cloud.encryption.disabled' : encryption.locked
            ? 'cloud.encryption.locked' : 'cloud.encryption.enabled')}
        </span>
      </div>
      <!-- One encryption version: a sync password. A folder encrypted before
           passwords existed only needs one set from a device holding its key. -->
      <p class="text-xs hint">{t(!encryption.enabled ? 'cloud.encryption.explain'
        : encryption.mode !== 'legacy' ? 'cloud.encryption.keyHint'
        : encryption.locked ? 'cloud.encryption.needsPasswordLocked' : 'cloud.encryption.needsPassword')}</p>
      {#if encryptionForm}
        <form class="encryption-form" onsubmit={submitEncryption}>
          <label class="field">
            <span>{t('cloud.encryption.password')}</span>
            <input type="password" bind:value={encryptionPassword} required
              autocomplete={encryptionForm === 'enable' ? 'new-password' : 'current-password'}
              spellcheck="false" autocapitalize="off"
              data-testid="project-encryption-secret" />
          </label>
          <label class="encryption-remember">
            <input type="checkbox" bind:checked={rememberEncryption} />
            <span>{t('cloud.encryption.remember')}</span>
          </label>
          <div class="encryption-actions">
            <button type="submit" class="primary" disabled={encryptionBusy || !encryptionPassword}
              data-testid="project-encryption-submit">
              {t(encryptionBusy ? 'cloud.encryption.working' : encryptionForm === 'unlock'
                ? 'cloud.encryption.unlock' : encryption.enabled
                ? 'cloud.encryption.setPassword' : 'cloud.encryption.enable')}
            </button>
            <button type="button" disabled={encryptionBusy}
              onclick={() => { encryptionForm = null; encryptionPassword = ''; encryptionError = null; }}>
              {t('cloud.cancel')}
            </button>
          </div>
          {#if encryptionError}<p class="error text-xs" role="alert">{encryptionError}</p>{/if}
        </form>
      {:else if !encryption.enabled}
        <button type="button" onclick={() => { encryptionForm = 'enable'; }} data-testid="project-encryption-enable">
          {t('cloud.encryption.enable')}
        </button>
      {:else if encryption.locked && encryption.mode !== 'legacy'}
        <button type="button" onclick={() => { encryptionForm = 'unlock'; }} data-testid="project-encryption-unlock">
          {t('cloud.encryption.unlock')}
        </button>
      {:else if !encryption.locked && encryption.mode === 'legacy'}
        <button type="button" class="primary" onclick={() => { encryptionForm = 'enable'; }} data-testid="project-encryption-set-password">
          {t('cloud.encryption.setPassword')}
        </button>
      {/if}
      {#if encryption.remembered === false && !encryption.locked && encryption.enabled}
        <p class="text-xs hint" role="status">{t('cloud.encryption.sessionOnly')}</p>
      {/if}
    </section>
  {/if}

{/snippet}

{#snippet folderFields()}
      <label class="field">
        <span class="text-sm">{t('webdav.directory.label')}</span>
        <input
          type="text"
          autocapitalize="off"
          autocomplete="off"
          spellcheck="false"
          disabled={useEndpointFolder}
          bind:value={remoteDirectory}
          oninput={() => (directoryTouched = true)}
          data-testid="cloud-remote-directory"
        />
        <span class="text-xs hint">{t('webdav.directory.hint')}</span>
      </label>
      <label class="text-xs flex items-center gap-2">
        <input type="checkbox" bind:checked={useEndpointFolder} onchange={() => (directoryTouched = true)} data-testid="cloud-use-endpoint-folder" />
        <span>{t('webdav.directory.useEndpoint')}</span>
      </label>
      <div class="text-xs hint" data-testid="cloud-directory-preview">
        <span>{directoryMode(selectedDirectory)}</span>
        {#if selectedFolder}
          <div>{t('webdav.directory.finalFolder')} <code class="path">{selectedFolder}</code></div>
        {/if}
      </div>
{/snippet}

<style>
  .cloud-panel {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .hint {
    color: var(--novelist-text-secondary);
  }
  .error {
    color: var(--novelist-error);
  }
  .ok-text {
    color: var(--novelist-success);
  }
  .notice {
    color: var(--novelist-text);
  }
  .cloud-form,
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .cloud-form {
    gap: 0.75rem;
  }
  input {
    font-size: 0.875rem;
    padding: 0.375rem 0.5rem;
    border-radius: var(--novelist-control-radius);
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    border: 1px solid var(--novelist-border);
    width: 100%;
    min-height: 2.25rem;
  }
  button {
    font-size: 0.8125rem;
    padding: 0.375rem 0.75rem;
    border-radius: var(--novelist-control-radius);
    border: 1px solid var(--novelist-border);
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    cursor: pointer;
    min-height: 2.25rem;
    white-space: nowrap;
  }
  button.primary {
    background: var(--novelist-accent);
    border-color: var(--novelist-accent);
    color: var(--novelist-on-accent);
  }
  button.danger {
    border-color: var(--novelist-error);
    color: var(--novelist-error);
  }
  button:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .card,
  .block {
    border: 1px solid var(--novelist-border);
    border-radius: 0.375rem;
    padding: 0.75rem;
  }
  .block {
    margin-top: 0.75rem;
  }
  .card-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .confirm {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    width: 100%;
  }
  .badge {
    font-size: 0.75rem;
    padding: 0.125rem 0.5rem;
    border-radius: 999px;
    border: 1px solid var(--novelist-border);
    color: var(--novelist-text-secondary);
    white-space: nowrap;
  }
  .badge.ok {
    color: var(--novelist-success);
    border-color: var(--novelist-success);
  }
  .badge.bad {
    color: var(--novelist-error);
    border-color: var(--novelist-error);
  }
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .path {
    overflow-wrap: anywhere;
    background: var(--novelist-code-bg);
    padding: 1px 4px;
    border-radius: 3px;
  }
  .min-w-0 {
    min-width: 0;
  }
  .compact .verbose {
    display: none;
  }
  .folder-options > summary {
    cursor: pointer;
    color: var(--novelist-text-secondary);
    padding: 0.25rem 0;
  }
  .encryption-options {
    margin-block: 0.75rem;
    padding: 0.75rem;
    border: 1px solid var(--novelist-border);
    border-radius: 0.5rem;
  }
  .encryption-heading, .encryption-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .encryption-heading { margin-bottom: 0.5rem; }
  .encryption-form { display: grid; gap: 0.75rem; margin-top: 0.75rem; }
  .encryption-remember { display: flex; align-items: center; gap: 0.5rem; font-size: 0.8125rem; }
  .encryption-remember input { width: 1rem; min-height: 1rem; accent-color: var(--novelist-accent); }
  .encryption-actions { justify-content: flex-start; }
  .encryption-options > button { margin-top: 0.75rem; }
  /* Comfortable touch targets on phones and tablets. */
  @media (pointer: coarse) {
    button,
    input {
      min-height: 2.75rem;
    }
  }
</style>
