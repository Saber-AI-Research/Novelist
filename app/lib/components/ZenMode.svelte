<script lang="ts">
  import { onMount } from 'svelte';
  import { uiStore } from '$lib/stores/ui.svelte';
  import { t } from '$lib/i18n';

  import type { Snippet } from 'svelte';

  interface Props {
    wordCount?: number;
    children: Snippet;
  }
  let { wordCount = 0, children }: Props = $props();

  let hudVisible = $state(true);
  let hudTimer: ReturnType<typeof setTimeout>;

  function resetHudTimer() {
    hudVisible = true;
    clearTimeout(hudTimer);
    hudTimer = setTimeout(() => { hudVisible = false; }, 3000);
  }

  onMount(() => {
    resetHudTimer();
    return () => clearTimeout(hudTimer);
  });
</script>

<div
  class="zen-overlay"
  data-testid="zen-mode"
  role="presentation"
  onmousemove={resetHudTimer}
  onpointerdown={resetHudTimer}
  onkeydown={resetHudTimer}
>
  <!-- Drag region for window movement -->
  <div data-tauri-drag-region class="zen-drag-strip"></div>

  <!-- The editor is rendered inside here by App.svelte -->
  {@render children()}

  {#if hudVisible}
    <div class="zen-hud">
      {t('zen.words', { count: wordCount.toLocaleString() })}
    </div>
  {/if}

  <button class="zen-exit-btn" onclick={() => uiStore.toggleZen()}>
    {t('zen.exit')}
  </button>
</div>

<style>
  .zen-overlay {
    position: fixed;
    inset: 0;
    z-index: 9999;
    background: #1a1a2e;
    display: flex;
    flex-direction: column;
    align-items: center;
  }

  .zen-drag-strip {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 38px;
    z-index: 1;
    -webkit-app-region: drag;
  }

  .zen-hud {
    position: fixed;
    bottom: 16px;
    right: 16px;
    color: rgba(224, 224, 224, 0.5);
    font-size: 12px;
    transition: opacity 300ms;
  }

  .zen-exit-btn {
    position: fixed;
    top: 8px;
    right: 8px;
    background: transparent;
    border: none;
    color: rgba(224, 224, 224, 0.3);
    font-size: 11px;
    cursor: pointer;
    opacity: 0;
    transition: opacity 300ms;
  }
  .zen-overlay:hover .zen-exit-btn { opacity: 1; }
  /* No hover on touch: keep the exit button reachable. */
  @media (hover: none) {
    .zen-exit-btn { opacity: 1; }
  }
  @media (pointer: coarse) {
    .zen-exit-btn {
      min-height: 44px;
      padding: 0 12px;
    }
  }

  /* Mobile: no window to drag. The overlay is the visible area, so the caret
     line stays above the on-screen keyboard, and the text keeps clear of the
     exit button, notch and home indicator. */
  :global(html[data-mobile='true']) .zen-overlay {
    top: var(--novelist-vv-top, 0px);
    bottom: auto;
    height: var(--novelist-vv-height, 100%);
    box-sizing: border-box;
    padding: calc(var(--novelist-safe-top) + var(--novelist-touch-target, 44px))
      var(--novelist-safe-right) var(--novelist-safe-bottom) var(--novelist-safe-left);
  }
  :global(html[data-mobile='true']) .zen-drag-strip {
    display: none;
  }
  :global(html[data-mobile='true']) .zen-exit-btn {
    position: absolute;
    top: var(--novelist-safe-top);
    right: calc(8px + var(--novelist-safe-right));
    min-height: var(--novelist-touch-target, 44px);
    font-size: 14px;
    color: rgba(224, 224, 224, 0.6);
  }
  :global(html[data-mobile='true']) .zen-hud {
    position: absolute;
    bottom: calc(16px + var(--novelist-safe-bottom));
    right: calc(16px + var(--novelist-safe-right));
  }
</style>
