<script lang="ts">
  import type { ConflictResolution } from '$lib/ipc/commands';
  import { t } from '$lib/i18n';

  let { paths, busy = false, testId = 'sync-conflicts', rowTestId = 'sync-conflict', onResolve }: {
    paths: string[];
    busy?: boolean;
    testId?: string;
    rowTestId?: string;
    onResolve: (path: string, resolution: ConflictResolution) => void | Promise<void>;
  } = $props();
</script>

{#if paths.length}
  <div class="sync-conflicts" data-testid={testId} aria-busy={busy}>
    <p role="status">{t('cloud.conflict.explain')}</p>
    {#each paths as path (path)}
      <div class="conflict" data-testid={rowTestId}>
        <code>{path}</code>
        <div class="actions">
          <button type="button" disabled={busy} onclick={() => onResolve(path, 'keep_local')}>{t('cloud.conflict.keepLocal')}</button>
          <button type="button" disabled={busy} onclick={() => onResolve(path, 'keep_remote')}>{t('cloud.conflict.keepRemote')}</button>
          {#if !path.startsWith('.novelist/')}
            <button type="button" disabled={busy} onclick={() => onResolve(path, 'keep_both')}>{t('cloud.conflict.keepBoth')}</button>
          {/if}
        </div>
      </div>
    {/each}
    <p class="hint">{t('cloud.conflict.backupNote')}</p>
  </div>
{/if}

<style>
  .sync-conflicts { margin-top: 0.75rem; font-size: 0.8125rem; color: var(--novelist-text); }
  p { margin: 0 0 0.5rem; }
  .conflict { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; padding: 0.5rem 0; }
  code { overflow-wrap: anywhere; background: var(--novelist-code-bg); padding: 1px 4px; border-radius: 3px; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .hint { margin-top: 0.5rem; color: var(--novelist-text-secondary); }
  button { min-height: 2.25rem; padding: 0.375rem 0.75rem; border: 1px solid var(--novelist-border); border-radius: var(--novelist-control-radius); background: var(--novelist-bg-secondary); color: var(--novelist-text); cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  button:hover:not(:disabled) { background: var(--novelist-sidebar-hover); }
  @media (pointer: coarse) {
    .sync-conflicts { font-size: 1rem; }
    button { min-width: var(--novelist-touch-target); min-height: var(--novelist-touch-target); }
  }
</style>
