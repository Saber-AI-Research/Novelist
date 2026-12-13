<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '$lib/i18n';
  import { registerBackLayer } from '$lib/services/back-layers';
  import { focusTrap } from './focus-trap';

  interface Props {
    filePath: string;
    onKeepMine: (path: string) => Promise<void>;
    onLoadTheirs: (path: string) => Promise<void>;
    onClose: (path: string) => void;
    onCancel: (path: string) => void;
  }

  let { filePath, onKeepMine, onLoadTheirs, onClose, onCancel }: Props = $props();
  let busy = $state(false);
  let error = $state<string | null>(null);

  const fileName = $derived(filePath.split('/').pop() || filePath);
  onMount(() => registerBackLayer(() => { if (!busy) onCancel(filePath); }, 2500));

  async function choose(resolve: (path: string) => Promise<void>) {
    if (busy) return;
    const path = filePath;
    busy = true;
    error = null;
    try {
      await resolve(path);
      onClose(path);
    } catch (failure) {
      if (path === filePath) error = failure instanceof Error ? failure.message : String(failure);
    } finally {
      busy = false;
    }
  }
</script>

<!-- Overlay -->
<div
  class="conflict-backdrop fixed inset-0 flex items-center justify-center"
  style="background: rgba(0, 0, 0, 0.5);"
  role="dialog"
  aria-modal="true"
  aria-labelledby="conflict-dialog-title"
  aria-busy={busy}
  tabindex="-1"
  use:focusTrap
>
  <div
    class="critical-card rounded-lg shadow-xl p-6 max-w-md w-full mx-4"
    style="background: var(--novelist-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
  >
    <h2 id="conflict-dialog-title" class="text-base font-semibold mb-3">
      {t('conflict.title')}
    </h2>

    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users must be able to scroll overflowing filenames and errors; WCAG 2.1.1.) -->
    <div class="critical-message text-sm mb-5" role="region" aria-labelledby="conflict-dialog-title" tabindex="0" style="color: var(--novelist-text-secondary);">
      <p>{t('conflict.message', { fileName })}</p>
      {#if error}
        <p class="resolve-error text-sm mt-4" role="alert">{t('conflict.resolveFailed', { error })}</p>
      {/if}
    </div>

    <div class="critical-actions flex flex-wrap gap-3 justify-end">
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer"
        style="background: transparent; color: var(--novelist-text-secondary);"
        disabled={busy}
        onclick={() => onCancel(filePath)}
      >{t('conflict.later')}</button>
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer hover:opacity-80"
        style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
        disabled={busy}
        onclick={() => choose(onKeepMine)}
      >
        {t('conflict.keepMine')}
      </button>
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer hover:opacity-80"
        style="background: var(--novelist-accent); color: var(--novelist-on-accent);"
        disabled={busy}
        onclick={() => choose(onLoadTheirs)}
      >
        {t('conflict.loadTheirs')}
      </button>
    </div>
  </div>
</div>

<style>
  .conflict-backdrop { z-index: 2500; }
  .critical-card { display: flex; flex-direction: column; max-height: calc(var(--novelist-vv-height, 100vh) - 32px); }
  h2, .critical-actions { flex-shrink: 0; }
  .critical-message { min-height: 0; overflow: auto; overflow-wrap: anywhere; }
  .resolve-error { color: var(--novelist-error); }
  :global(html[data-mobile='true']) .conflict-backdrop { top: var(--novelist-vv-top, 0px); bottom: auto; height: var(--novelist-vv-height, 100%); padding: var(--novelist-dialog-inset); }
  :global(html[data-mobile='true']) .critical-card { max-height: 100%; margin: 0; }
  button:disabled { opacity: 0.55; cursor: default; }
  @media (pointer: coarse) {
    button { min-width: var(--novelist-touch-target); min-height: var(--novelist-touch-target); }
  }
</style>
