<script lang="ts">
  import { t } from '$lib/i18n';

  interface Props {
    page: number;
    pageCount: number;
    onChange: (page: number) => void;
    /** Prefix for `data-testid`s: `<id>-prev`, `<id>-next`, `<id>-indicator`. */
    testId: string;
    /** Accessible name of the navigation landmark. */
    label: string;
  }

  let { page, pageCount, onChange, testId, label }: Props = $props();
</script>

{#if pageCount > 1}
  <nav class="list-pagination" aria-label={label} data-testid={testId}>
    <button
      type="button"
      class="page-btn"
      disabled={page <= 1}
      onclick={() => onChange(page - 1)}
      aria-label={t('pagination.previous')}
      data-testid="{testId}-prev"
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M10 3L5 8l5 5"/></svg>
      <span>{t('pagination.prevShort')}</span>
    </button>
    <span class="page-indicator" aria-live="polite" data-testid="{testId}-indicator">
      {t('pagination.indicator', { page, count: pageCount })}
    </span>
    <button
      type="button"
      class="page-btn"
      disabled={page >= pageCount}
      onclick={() => onChange(page + 1)}
      aria-label={t('pagination.next')}
      data-testid="{testId}-next"
    >
      <span>{t('pagination.nextShort')}</span>
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 3l5 5-5 5"/></svg>
    </button>
  </nav>
{/if}

<style>
  .list-pagination {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding-top: 0.25rem;
  }
  .page-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.75rem;
    padding: 0.2rem 0.6rem;
    font-size: 0.8rem;
    border: 1px solid var(--novelist-border);
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    white-space: nowrap;
  }
  .page-btn:hover:not(:disabled) {
    border-color: var(--novelist-accent);
    color: var(--novelist-text);
  }
  .page-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .page-btn:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 1px;
  }
  .page-indicator {
    font-size: 0.8rem;
    color: var(--novelist-text-secondary);
    font-variant-numeric: tabular-nums;
    min-width: 6em;
    text-align: center;
  }
  @media (pointer: coarse) {
    .page-btn { min-height: 2.75rem; padding-inline: 0.9rem; }
  }
</style>
