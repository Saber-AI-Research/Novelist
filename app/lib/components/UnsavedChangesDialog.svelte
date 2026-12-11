<script lang="ts">
  import { onMount } from 'svelte';
  import { t } from '$lib/i18n';
  import { registerBackLayer } from '$lib/services/back-layers';
  import { focusTrap } from './focus-trap';

  interface Props {
    fileNames: string;
    saveLabel: string;
    onSave: () => void;
    onDontSave: () => void;
    onCancel: () => void;
  }

  let { fileNames, saveLabel, onSave, onDontSave, onCancel }: Props = $props();
  onMount(() => registerBackLayer(() => onCancel(), 3000));

  function handleBackdropClick(e: MouseEvent) {
    if (e.target === e.currentTarget) onCancel();
  }

  function focusPrimary(el: HTMLButtonElement) {
    const frame = requestAnimationFrame(() => { if (el.isConnected) el.focus(); });
    return { destroy() { cancelAnimationFrame(frame); } };
  }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="unsaved-backdrop fixed inset-0 flex items-center justify-center"
  style="background: rgba(0, 0, 0, 0.5);"
  onclick={handleBackdropClick}
  data-testid="unsaved-changes-dialog"
>
  <div
    class="critical-card rounded-lg shadow-xl p-6 max-w-md w-full mx-4"
    style="background: var(--novelist-bg); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
    role="dialog"
    aria-modal="true"
    aria-labelledby="unsaved-dialog-title"
    tabindex="-1"
    use:focusTrap
  >
    <h2 id="unsaved-dialog-title" class="text-base font-semibold mb-3">
      {t('dialog.unsavedChanges')}
    </h2>

    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users must be able to scroll overflowing filenames; WCAG 2.1.1.) -->
    <div class="critical-message text-sm mb-5 whitespace-pre-line" role="region" aria-labelledby="unsaved-dialog-title" tabindex="0" style="color: var(--novelist-text-secondary);">
      <p>{t('dialog.unsavedBeforeClose', { names: fileNames })}</p>
    </div>

    <div class="critical-actions flex flex-wrap gap-3 justify-end">
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer hover:opacity-80"
        style="background: transparent; color: var(--novelist-text-secondary);"
        onclick={onCancel}
        data-testid="unsaved-cancel"
      >
        {t('dialog.unsavedCancel')}
      </button>
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer hover:opacity-80"
        style="background: var(--novelist-bg-secondary); color: var(--novelist-text); border: 1px solid var(--novelist-border);"
        onclick={onDontSave}
        data-testid="unsaved-dont-save"
      >
        {t('dialog.dontSave')}
      </button>
      <button
        type="button"
        class="px-4 py-2 text-sm rounded cursor-pointer hover:opacity-80"
        style="background: var(--novelist-accent); color: var(--novelist-on-accent);"
        onclick={onSave}
        use:focusPrimary
        data-testid="unsaved-save"
      >
        {saveLabel}
      </button>
    </div>
  </div>
</div>

<style>
  .unsaved-backdrop { z-index: 3000; }
  .critical-card { display: flex; flex-direction: column; max-height: calc(var(--novelist-vv-height, 100vh) - 32px); }
  h2, .critical-actions { flex-shrink: 0; }
  .critical-message { min-height: 0; overflow: auto; overflow-wrap: anywhere; }
  :global(html[data-mobile='true']) .unsaved-backdrop { top: var(--novelist-vv-top, 0px); bottom: auto; height: var(--novelist-vv-height, 100%); padding: var(--novelist-dialog-inset); }
  :global(html[data-mobile='true']) .critical-card { max-height: 100%; margin: 0; }
  @media (pointer: coarse) {
    button { min-width: var(--novelist-touch-target); min-height: var(--novelist-touch-target); }
  }
</style>
