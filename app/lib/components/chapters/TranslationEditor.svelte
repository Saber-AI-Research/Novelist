<script lang="ts">
  import { untrack } from 'svelte';
  import { i18n } from '$lib/i18n';
  import type { TabState } from '$lib/stores/tabs.svelte';
  import { createChapter } from './chapter.svelte';
  import {
    parseBookTranslationFile,
    serializeBookTranslationFile,
    updateSegmentReference,
    updateSegmentTranslation,
    type BookTranslationFile,
    type TranslationReferenceProvider,
  } from './model';

  import { requestTranslationReference, isTranslationReferenceAbort } from '$lib/services/translation-reference';

  let file = $state<BookTranslationFile | null>(null);
  let error = $state('');
  let pendingReferences = $state<Record<string, boolean>>({});
  let referenceErrors = $state<Record<string, string>>({});
  let composing = false;
  let deferredSync: string | null = null;
  let { paneId, tab }: { paneId: string; tab: TabState } = $props();

  // EditorPane keys this instance to one tab and reload version.
  const chapter = untrack(() => createChapter(paneId, tab, loadContent));
  const saveState = $derived(chapter.saveState);
  const filePath = $derived(tab.filePath);
  const saveError = $derived(chapter.saveError);

  const messages = {
    en: {
      myTranslation: 'My translation',
      originalReferences: 'Original / References',
      original: 'Original',
      google: 'Google',
      llm: 'AI Talk',
      request: 'Request',
      refresh: 'Refresh',
      navigation: 'Chapter navigation',
      previous: 'Previous chapter',
      next: 'Next chapter',
      saved: 'Saved',
      saving: 'Saving',
      unsaved: 'Unsaved',
      saveFailed: 'Save failed',
      opening: 'Opening translation chapter...',
      invalid: 'This translation chapter is damaged or uses an unsupported format. The file is unchanged.',
      retry: 'Try again',
      referenceFailed: 'Reference request failed',
      segment: 'Translation',
      languageAuto: 'Auto detect',
    },
    'zh-CN': {
      myTranslation: '我的译文',
      originalReferences: '原文 / 参考译文',
      original: '原文',
      google: 'Google',
      llm: '当前 AI Talk 模型',
      request: '获取参考',
      refresh: '刷新',
      navigation: '章节导航',
      previous: '上一章',
      next: '下一章',
      saved: '已保存',
      saving: '保存中',
      unsaved: '未保存',
      saveFailed: '保存失败',
      opening: '正在打开翻译章节...',
      invalid: '翻译章节已损坏，或格式暂不支持。原文件未改动。',
      retry: '重试',
      referenceFailed: '参考译文请求失败',
      segment: '译文',
      languageAuto: '自动识别',
    },
  } as const;

  function text(key: keyof typeof messages.en): string {
    return messages[i18n.locale][key];
  }

  function loadContent(content: string) {
    // Do not replace the native text area's pre-edit text while an IME is open.
    if (composing) {
      deferredSync = content;
      return;
    }
    try {
      file = parseBookTranslationFile(content);
      error = '';
    } catch {
      file = null;
      error = text('invalid');
    }
  }

  function commitLocalChange(next: BookTranslationFile) {
    file = next;
    chapter.edit(serializeBookTranslationFile(next));
  }

  function editTranslation(segmentId: string, translation: string) {
    if (!file) return;
    const segment = file.segments.find((candidate) => candidate.id === segmentId);
    if (!segment || segment.translation === translation) return;
    commitLocalChange(updateSegmentTranslation(file, segmentId, translation));
  }

  /** Apply a sibling edit that was held back while the IME composed. */
  function finishComposition() {
    composing = false;
    const sync = deferredSync;
    deferredSync = null;
    if (sync !== null) loadContent(sync);
    chapter.finishComposition();
  }

  function handleTranslationInput(
    event: Event & { currentTarget: HTMLTextAreaElement },
    segmentId: string,
  ) {
    if (event instanceof InputEvent && event.isComposing) return;
    // WebKit may deliver the commit as a plain input after compositionend.
    if (composing) finishComposition();
    editTranslation(segmentId, event.currentTarget.value);
  }

  function handleCompositionEnd(
    event: CompositionEvent & { currentTarget: HTMLTextAreaElement },
    segmentId: string,
  ) {
    // A sibling edit that arrived mid-composition lands first; the committed
    // text is then published on top of it under the updated chapter.
    finishComposition();
    editTranslation(segmentId, event.currentTarget.value);
  }

  function referenceKey(segmentId: string, provider: TranslationReferenceProvider): string {
    return `${segmentId}:${provider}`;
  }

  async function requestReference(segmentId: string, provider: TranslationReferenceProvider) {
    const segment = file?.segments.find(candidate => candidate.id === segmentId);
    const key = referenceKey(segmentId, provider);
    if (!file || !segment || pendingReferences[key]) return;
    pendingReferences[key] = true;
    delete referenceErrors[key];
    const { sourceLanguage, targetLanguage } = file.book;
    const source = segment.source;
    try {
      const reference = await requestTranslationReference({
        provider, source, sourceLanguage, targetLanguage,
      }, chapter.signal);
      if (!chapter.current() || !file) return;
      // A split pane may have edited this chapter during the request. The
      // displayed file can lag the shared tab while an IME is composing.
      const latest = parseBookTranslationFile(tab.content);
      const current = latest.segments.find(candidate => candidate.id === segmentId);
      if (!current || current.source !== source || latest.book.sourceLanguage !== sourceLanguage
        || latest.book.targetLanguage !== targetLanguage) return;
      const updated = updateSegmentReference(latest, segmentId, provider, reference);
      if (composing) {
        deferredSync = serializeBookTranslationFile(updated);
        chapter.edit(deferredSync);
      } else {
        commitLocalChange(updated);
      }
    } catch (cause) {
      if (!isTranslationReferenceAbort(cause)) {
        referenceErrors[key] = cause instanceof Error ? cause.message : text('referenceFailed');
      }
    } finally {
      delete pendingReferences[key];
    }
  }
</script>

<div class="app-shell" lang={i18n.locale} data-testid="book-translation-editor">
  {#if file}
    <header>
      <div class="chapter-heading">
        <div class="book-mark" aria-hidden="true">译</div>
        <div class="heading-copy">
          <h1>{file.chapter.title}</h1>
          <p>
            {file.book.title}
            {#if file.book.author} · {file.book.author}{/if}
            <span class="language-pair">
              {file.book.sourceLanguage ?? text('languageAuto')} → {file.book.targetLanguage}
            </span>
          </p>
        </div>
      </div>
      <nav class="chapter-nav" aria-label={text('navigation')}>
        <button
          type="button"
          class="nav-button"
          title={text('previous')}
          aria-label={text('previous')}
          disabled={!file.chapter.previousPath}
          onclick={() => chapter.open(file?.chapter.previousPath ?? null)}
        >←</button>
        <span>{file.chapter.index} / {file.chapter.total}</span>
        <button
          type="button"
          class="nav-button"
          title={text('next')}
          aria-label={text('next')}
          disabled={!file.chapter.nextPath}
          onclick={() => chapter.open(file?.chapter.nextPath ?? null)}
        >→</button>
      </nav>
    </header>

    <main data-testid="book-translation-workspace" class="workspace" aria-label={text('originalReferences')}>
      <div class="column-headings" aria-hidden="true">
        <div>{text('myTranslation')}</div>
        <div>{text('originalReferences')}</div>
      </div>
      {#each file.segments as segment, index (segment.id)}
        <!-- Source comes first in the DOM: narrow layouts stack it above the
             translation box (so the original stays visible while the soft
             keyboard is up); wide layouts place it in the right column. -->
        <section class="segment-row">
          <div class="source-cell">
            <div class="source-label" aria-hidden="true">{text('original')}</div>
            <div class="source-text" data-testid={`book-translation-source-${segment.id}`}>{segment.source}</div>
            <div class="references" aria-label={text('originalReferences')}>
              {#each (['google', 'llm'] as TranslationReferenceProvider[]) as provider}
                {@const key = referenceKey(segment.id, provider)}
                {@const reference = provider === 'google' ? segment.googleReference : segment.llmReference}
                <div class="reference-row">
                  <span class="reference-label">{provider === 'google' ? text('google') : text('llm')}</span>
                  {#if reference}
                    <span
                      class="reference-text"
                      data-testid={provider === 'google'
                        ? `book-translation-google-reference-${segment.id}`
                        : `book-translation-llm-reference-${segment.id}`}
                    >{reference}</span>
                    <button
                      type="button"
                      class="reference-button refresh"
                      data-testid={provider === 'google'
                        ? `book-translation-google-${segment.id}`
                        : `book-translation-llm-${segment.id}`}
                      disabled={pendingReferences[key]}
                      aria-label={`${provider === 'google' ? text('google') : text('llm')} ${text('refresh')}`}
                      onclick={() => requestReference(segment.id, provider)}
                    >{pendingReferences[key] ? '…' : text('refresh')}</button>
                  {:else}
                    <button
                      type="button"
                      class="reference-button"
                      data-testid={provider === 'google'
                        ? `book-translation-google-${segment.id}`
                        : `book-translation-llm-${segment.id}`}
                      disabled={pendingReferences[key]}
                      aria-label={`${provider === 'google' ? text('google') : text('llm')} ${text('request')}`}
                      onclick={() => requestReference(segment.id, provider)}
                    >{pendingReferences[key] ? '…' : text('request')}</button>
                  {/if}
                </div>
                {#if referenceErrors[key]}
                  <div class="reference-error" role="alert">{referenceErrors[key]}</div>
                {/if}
              {/each}
            </div>
          </div>
          <div class="translation-cell">
            <label for={`translation-${paneId}-${segment.id}`}>
              <span>{text('segment')} {index + 1}</span>
              <span class="segment-id">{segment.id}</span>
            </label>
            <textarea
              id={`translation-${paneId}-${segment.id}`}
              data-testid={`book-translation-translation-${segment.id}`}
              rows="4"
              value={segment.translation}
              aria-label={`${text('segment')} ${index + 1}`}
              oninput={(event) => handleTranslationInput(event, segment.id)}
              oncompositionstart={(event) => { composing = true; chapter.startComposition(event.currentTarget); }}
              oncompositionend={(event) => handleCompositionEnd(event, segment.id)}
            ></textarea>
          </div>
        </section>
      {/each}
    </main>

    <footer>
      <span class="path-label" title={filePath}>{filePath.split(/[\\/]/).pop()}</span>
      {#if saveState === 'saved'}
        <span class="save-state saved">{text('saved')}</span>
      {:else if saveState === 'saving'}
        <span class="save-state">{text('saving')}</span>
      {:else if saveState === 'dirty'}
        <span class="save-state">{text('unsaved')}</span>
      {:else if saveState === 'error'}
        <span class="save-state error" role="alert">{saveError || text('saveFailed')}</span>
      {:else}
        <span class="save-state">{saveError}</span>
      {/if}
    </footer>
  {:else}
    <div class="error-state" role={error ? 'alert' : 'status'}>
      <p>{error || text('opening')}</p>
      {#if error && tab.content}
        <button type="button" onclick={() => loadContent(tab.content)}>{text('retry')}</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  button, textarea {
    font: inherit;
  }
  .app-shell {
    container-type: inline-size;
    overflow: hidden;
    color: var(--novelist-text);
    background: var(--novelist-bg);
    width: 100%;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  header {
    min-height: 62px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 18px;
    padding: 10px 18px;
    border-bottom: 1px solid var(--novelist-border, #e6e6e6);
  }
  .chapter-heading {
    /* A 180px basis keeps chapter navigation on the title row (long titles
       truncate); only very narrow frames wrap it below. */
    flex: 1 1 180px;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .book-mark {
    width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    color: var(--novelist-accent, #2f6fce);
    background: var(--novelist-bg-secondary, #f4f6fa);
    border: 1px solid var(--novelist-border, #e0e4eb);
    border-radius: 6px;
    font-size: .82rem;
    font-weight: 700;
  }
  .heading-copy {
    min-width: 0;
  }
  h1, p {
    margin: 0;
  }
  h1 {
    overflow: hidden;
    font-size: .92rem;
    font-weight: 650;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  p {
    margin-top: 3px;
    overflow: hidden;
    color: var(--novelist-text-secondary, #6f6f6f);
    font-size: .68rem;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .language-pair {
    margin-left: 8px;
    color: var(--novelist-text-tertiary, #8a8a8a);
  }
  .chapter-nav {
    display: flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
  }
  .chapter-nav > span {
    min-width: 48px;
    color: var(--novelist-text-secondary, #6f6f6f);
    font-size: .68rem;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
  .nav-button {
    width: 29px;
    height: 29px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
    color: var(--novelist-text-secondary, #666);
    background: transparent;
    border: 0;
    border-radius: 5px;
    cursor: pointer;
    font-size: 1.05rem;
  }
  .nav-button:hover:not(:disabled) {
    color: var(--novelist-text, #222);
    background: var(--novelist-bg-secondary, #f3f3f3);
  }
  .nav-button:disabled {
    opacity: .3;
    cursor: default;
  }
  .workspace {
    min-height: 0;
    flex: 1;
    overflow: auto;
    padding: 0 18px 40px;
  }
  .column-headings {
    position: sticky;
    top: 0;
    z-index: 2;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 18px;
    padding: 12px 0 8px;
    color: var(--novelist-text-secondary, #777);
    background: var(--novelist-bg, #fff);
    border-bottom: 1px solid var(--novelist-border, #e6e6e6);
    font-size: .72rem;
    font-weight: 650;
  }
  .segment-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 18px;
    padding: 17px 0 20px;
    border-bottom: 1px solid var(--novelist-border, #ececec);
  }
  .translation-cell, .source-cell {
    min-width: 0;
  }
  /* Wide layouts: translation left, original right (DOM order is source
     first so narrow layouts can stack it on top). */
  .translation-cell {
    grid-column: 1;
    grid-row: 1;
  }
  .source-cell {
    grid-column: 2;
    grid-row: 1;
  }
  .source-label {
    display: none;
    margin-bottom: 7px;
    color: var(--novelist-text-secondary, #777);
    font-size: .67rem;
  }
  .translation-cell label {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 7px;
    color: var(--novelist-text-secondary, #777);
    font-size: .67rem;
  }
  .segment-id {
    overflow: hidden;
    color: var(--novelist-text-tertiary, #aaa);
    font-size: .6rem;
    text-overflow: ellipsis;
  }
  textarea {
    width: 100%;
    min-height: 78px;
    padding: 10px 11px;
    color: var(--novelist-text, #242424);
    background: var(--novelist-bg, #fff);
    border: 1px solid var(--novelist-border, #d9d9d9);
    border-radius: 5px;
    font-family: var(--novelist-editor-font, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: var(--novelist-editor-font-size, .94rem);
    line-height: 1.65;
    resize: vertical;
  }
  textarea:focus {
    outline: 2px solid color-mix(in srgb, var(--novelist-accent, #2f6fce) 38%, transparent);
    outline-offset: 1px;
    border-color: var(--novelist-accent, #2f6fce);
  }
  .source-text {
    min-height: 78px;
    padding: 10px 11px;
    color: var(--novelist-text, #333);
    background: var(--novelist-bg-secondary, #fafafa);
    border: 1px solid var(--novelist-border, #e5e5e5);
    border-radius: 5px;
    font-family: var(--novelist-editor-font, Georgia, serif);
    font-size: var(--novelist-editor-font-size, .94rem);
    line-height: 1.65;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .references {
    margin-top: 9px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .reference-row {
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 7px;
    color: var(--novelist-text-secondary, #666);
    font-size: .72rem;
    line-height: 1.45;
  }
  .reference-label {
    width: 82px;
    flex: 0 0 auto;
    color: var(--novelist-text-tertiary, #888);
    font-weight: 600;
  }
  .reference-text {
    min-width: 0;
    flex: 1;
    color: var(--novelist-text, #444);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .reference-button {
    flex: 0 0 auto;
    padding: 2px 7px;
    color: var(--novelist-accent, #2f6fce);
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--novelist-accent, #2f6fce) 35%, var(--novelist-border, #ddd));
    border-radius: 4px;
    cursor: pointer;
    font-size: .65rem;
  }
  .reference-button:hover:not(:disabled) {
    background: var(--novelist-bg-secondary, #f3f6fb);
  }
  .reference-button:disabled {
    opacity: .5;
    cursor: default;
  }
  .reference-error {
    margin-left: 89px;
    color: var(--novelist-error, #c53d43);
    font-size: .66rem;
  }
  footer {
    min-height: 28px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 14px;
    color: var(--novelist-text-tertiary, #777);
    background: var(--novelist-bg-secondary, #f7f7f7);
    border-top: 1px solid var(--novelist-border, #e6e6e6);
    font-size: .65rem;
  }
  .path-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .save-state.saved {
    color: var(--novelist-success, #3b8056);
  }
  .save-state.error {
    color: var(--novelist-error, #c53d43);
  }
  .error-state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    color: var(--novelist-text-secondary, #777);
    font-size: .82rem;
  }
  .error-state button {
    padding: 6px 12px;
    color: var(--novelist-text, #333);
    background: var(--novelist-bg-secondary, #f3f3f3);
    border: 1px solid var(--novelist-border, #ddd);
    border-radius: 5px;
    cursor: pointer;
  }
  @media (hover: none), (pointer: coarse) {
    .nav-button {
      width: 44px;
      height: 44px;
    }
    .workspace {
      overscroll-behavior: contain;
    }
    textarea {
      /* iOS zooms the page when focusing a field under 16px. */
      font-size: max(16px, var(--novelist-editor-font-size, .94rem));
    }
    .reference-row {
      align-items: center;
    }
    .reference-button {
      min-width: 44px;
      min-height: 44px;
      padding: 0 12px;
      font-size: .75rem;
      touch-action: manipulation;
    }
    .error-state button {
      min-height: 44px;
      padding: 0 16px;
    }
    footer {
      min-height: 32px;
    }
  }
  /* Narrow frames (phones, iPad Slide Over/split): stack each segment with the
     original above its translation box; both stay on screen per segment. */
  @container (max-width: 719px) {
    header { padding: 8px 10px; }
    .chapter-nav { margin-left: auto; }
    .workspace { padding-left: 10px; padding-right: 10px; }
    .column-headings { display: none; }
    .segment-row {
      grid-template-columns: minmax(0, 1fr);
      gap: 10px;
      padding: 14px 0 18px;
    }
    .translation-cell, .source-cell {
      grid-column: auto;
      grid-row: auto;
    }
    .source-label { display: block; }
    .language-pair { display: none; }
    .reference-label { width: 62px; }
    .reference-error { margin-left: 69px; }
  }
</style>
