<script lang="ts">
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Check from '@lucide/svelte/icons/check';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import { projectStore } from '$lib/stores/project.svelte';
  import { projectSync, setLastSync } from '$lib/stores/project-sync.svelte';
  import { commands } from '$lib/ipc/commands';
  import { syncCurrentProject } from '$lib/services/project-sync';
  import { t, i18n } from '$lib/i18n';
  import { formatLastSync } from '$lib/utils/last-sync';

  let { touch = false }: { touch?: boolean } = $props();
  const current = $derived(projectSync.projectDir === projectStore.dirPath);
  const busy = $derived(current && projectSync.busy);
  // A failing automatic sync outranks an earlier manual success.
  const backgroundFailed = $derived(
    !!projectStore.dirPath && projectSync.backgroundErrorFor === projectStore.dirPath,
  );
  const failed = $derived(backgroundFailed || (current && projectSync.outcome === 'error'));
  // The check is a brief confirmation, not a resting state.
  const flashing = $derived(!busy && !failed && !!projectStore.dirPath
    && projectSync.flashFor === projectStore.dirPath);
  const lastSync = $derived(
    projectStore.dirPath && projectSync.lastSyncFor === projectStore.dirPath && projectSync.lastSyncAt
      ? t('sync.action.lastSync', { time: formatLastSync(projectSync.lastSyncAt, i18n.locale) })
      : t('sync.action.neverSynced'),
  );
  // The tooltip needs the stored time before this session's first sync.
  $effect(() => {
    const dir = projectStore.dirPath;
    if (!dir || projectSync.lastSyncFor === dir) return;
    void commands.getCloudProjectBinding(dir).then((result) => {
      if (result.status === 'ok' && projectStore.dirPath === dir && projectSync.lastSyncFor !== dir) {
        setLastSync(dir, result.data.last_sync);
      }
    }).catch(() => {});
  });
  const label = $derived(busy ? t('settings.sync.syncing') : t('settings.sync.syncNow'));
  const status = $derived(
    busy ? label
      : failed ? (backgroundFailed ? `${t('sync.action.retry')} · ${projectSync.backgroundError}` : t('sync.action.retry'))
      : flashing ? `${t('sync.action.justSynced')} · ${lastSync}`
      : `${label} · ${lastSync}`,
  );
  // Announce outcomes only; the resting tooltip is not news.
  const announcement = $derived(
    !current && !backgroundFailed ? '' : busy ? label : failed ? status : flashing ? t('sync.action.justSynced') : '',
  );
</script>

<button
  type="button"
  class="sync-button"
  class:touch
  class:failed={failed}
  class:flashing
  data-testid={touch ? 'mobile-sync' : 'project-sync'}
  aria-label={label}
  aria-busy={busy}
  title={status}
  disabled={!projectStore.dirPath || projectSync.busy}
  onclick={() => void syncCurrentProject()}
>
  <span class:spinning={busy}>
    {#if flashing}
      <Check size={touch ? 20 : 14} aria-hidden="true" />
    {:else if failed && !busy}
      <CircleAlert size={touch ? 20 : 14} aria-hidden="true" />
    {:else}
      <RefreshCw size={touch ? 20 : 14} aria-hidden="true" />
    {/if}
  </span>
</button>
<span class="sr-only" role="status">{announcement}</span>

<style>
  .sync-button {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    padding: 4px 6px;
    border: 1px solid var(--novelist-border);
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
  }
  .sync-button > span { display: inline-flex; }
  .sync-button:hover:not(:disabled), .sync-button:active:not(:disabled) {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-accent);
  }
  .sync-button:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: -2px;
  }
  .sync-button:disabled { opacity: 0.4; cursor: default; }
  .sync-button[aria-busy='true'] { opacity: 1; color: var(--novelist-accent); }
  .sync-button.flashing { color: var(--novelist-accent); }
  .sync-button.failed { color: var(--novelist-error, var(--novelist-text)); }
  .sync-button.touch {
    flex: 0 0 var(--novelist-touch-target);
    width: var(--novelist-touch-target);
    height: var(--novelist-touch-target);
    padding: 0;
    border: 0;
    border-radius: 8px;
    -webkit-tap-highlight-color: transparent;
  }
  .spinning { animation: sync-spin 1s linear infinite; }
  @keyframes sync-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .spinning { animation: none; } }
  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
    border: 0;
  }
</style>
