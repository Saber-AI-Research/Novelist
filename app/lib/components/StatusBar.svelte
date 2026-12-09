<script lang="ts">
  import { projectStore } from '$lib/stores/project.svelte';
  import { tabsStore } from '$lib/stores/tabs.svelte';
  import { t } from '$lib/i18n';
  import { agentBridgeStore } from '$lib/stores/agent-bridge.svelte';

  interface Props {
    wordCount?: number;
    cursorLine?: number;
    cursorCol?: number;
  }

  let { wordCount = 0, cursorLine = 1, cursorCol = 1 }: Props = $props();

  let dailyGoal = $derived(projectStore.config?.writing?.daily_goal ?? 2000);
  let goalPercent = $derived(dailyGoal > 0 ? Math.min(100, Math.round((wordCount / dailyGoal) * 100)) : 0);

  let activeFileName = $derived(tabsStore.activeTab?.fileName ?? '');

  let fileSize = $derived.by(() => {
    const tab = tabsStore.activeTab;
    if (!tab) return '';
    const entry = projectStore.files.find(f => f.path === tab.filePath);
    if (!entry || entry.size == null) return '';
    if (entry.size < 1024) return `${entry.size} B`;
    if (entry.size < 1024 * 1024) return `${(entry.size / 1024).toFixed(1)} KB`;
    return `${(entry.size / (1024 * 1024)).toFixed(1)} MB`;
  });
</script>

<div
  class="h-5 flex items-center px-3 gap-2 select-none"
  data-testid="status-bar"
  style="background: var(--novelist-editor-chrome-bg, var(--novelist-desk-bg, var(--novelist-bg))); color: var(--novelist-text-tertiary); font-size: 0.65rem; letter-spacing: 0.01em;"
>
  <span data-testid="status-word-count">{t('status.words', { count: wordCount })}</span>
  {#if goalPercent > 0}
    <span class="opacity-50">·</span>
    <span>{t('status.goalProgress', { percent: goalPercent, goal: dailyGoal })}</span>
  {/if}

  <span class="ml-auto flex items-center gap-2">
    {#if agentBridgeStore.connected}
      <button
        type="button"
        class="status-agent"
        data-testid="status-agent-connected"
        title={t('status.agentDisconnect')}
        onclick={() => agentBridgeStore.disconnect()}
      >{t('status.agentConnected', { names: agentBridgeStore.status.clients.join(', ') })}</button>
      <span class="opacity-50">·</span>
    {/if}
    {#if activeFileName}
      <span data-testid="status-file-name">{activeFileName}</span>
      {#if fileSize}
        <span class="opacity-50">·</span>
        <span>{fileSize}</span>
      {/if}
      <span class="status-cursor-sep opacity-50">·</span>
    {/if}
    <span class="status-cursor" data-testid="status-cursor-pos">{t('status.lineCol', { line: cursorLine, col: cursorCol })}</span>
  </span>
</div>

<style>
  .status-agent {
    color: var(--novelist-accent);
    background: none;
    border: none;
    padding: 0;
    font: inherit;
    cursor: pointer;
  }
  .status-agent:hover {
    text-decoration: underline;
  }
  :global(html[data-layout='phone']) .status-cursor,
  :global(html[data-layout='phone']) .status-cursor-sep {
    display: none;
  }
  :global(html[data-mobile='true']) [data-testid='status-bar'] {
    min-height: 24px;
    line-height: 1.25;
  }
</style>
