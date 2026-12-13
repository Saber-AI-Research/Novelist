<script lang="ts">
  import { onMount } from 'svelte';
  import { open as openDialog } from '@tauri-apps/plugin-dialog';
  import { homeDir } from '@tauri-apps/api/path';
  import Languages from '@lucide/svelte/icons/languages';
  import BookOpen from '@lucide/svelte/icons/book-open';
  import { commands } from '$lib/ipc/commands';
  import type { TemplateInfo } from '$lib/ipc/commands';
  import { i18n, t } from '$lib/i18n';
  import { platform } from '$lib/stores/platform.svelte';
  import { categoryLabel, templateName, templateDescription } from '$lib/utils/templateI18n';
  import { isImeComposing } from '$lib/utils/ime';
  import { focusTrap } from './focus-trap';

  const LITERARY_TEMPLATE_ID = 'literary-commentary';
  const BOOK_TRANSLATION_TEMPLATE_ID = 'book-translation';
  const BOOK_TRANSLATION_CATEGORY = 'book-translation';
  const BOOK_TRANSLATION_TEMPLATE: TemplateInfo = {
    id: BOOK_TRANSLATION_TEMPLATE_ID,
    name: 'Book Translation',
    description: 'Import a book and create a chapter-by-chapter translation project',
    category: BOOK_TRANSLATION_CATEGORY,
    builtin: true,
  };
  const LITERARY_CATEGORY = 'literary-study';
  const LITERARY_TEMPLATE: TemplateInfo = {
    id: LITERARY_TEMPLATE_ID,
    name: 'Literary Commentary',
    description: 'Import a book and create a close-reading transcription project',
    category: LITERARY_CATEGORY,
    builtin: true,
  };

  interface Props {
    onClose: () => void;
    onProjectCreated: (path: string) => void;
    onLiteraryImport: () => void;
    onBookTranslationImport: () => void;
  }
  let { onClose, onProjectCreated, onLiteraryImport, onBookTranslationImport }: Props = $props();

  // Always offer a clean writing project, even while user templates are loading.
  const blank: TemplateInfo = { id: 'blank', name: 'Blank', description: '', category: 'general', builtin: true };
  let templates = $state<TemplateInfo[]>([blank, LITERARY_TEMPLATE, BOOK_TRANSLATION_TEMPLATE]);
  let selectedTemplate = $state<TemplateInfo>(blank);
  let projectName = $state(t('newProject.namePlaceholder'));
  let parentDir = $state('');
  /** Mobile projects always live in the sandbox library (no directory picker). */
  const useLibrary = platform.isMobile;
  let creating = $state(false);
  let error = $state('');
  let nameInput = $state<HTMLInputElement | null>(null);

  // Categories derived from templates
  let categories = $derived.by(() => {
    const cats = new Map<string, TemplateInfo[]>();
    for (const tpl of templates) {
      const cat = tpl.category || 'other';
      if (!cats.has(cat)) cats.set(cat, []);
      cats.get(cat)!.push(tpl);
    }
    return cats;
  });

  let selectedCategory = $state<string | null>(null);

  let filteredTemplates = $derived.by(() => {
    if (!selectedCategory) return templates;
    return templates.filter(t => (t.category || 'other') === selectedCategory);
  });

  function chooseCategory(category: string | null) {
    selectedCategory = category;
    if (!filteredTemplates.some(template => template.id === selectedTemplate.id)) selectedTemplate = filteredTemplates[0] ?? blank;
  }

  // Template icons (simple SVG paths)
  function templateIcon(id: string): string {
    switch (id) {
      case 'blank': return 'M4 2h8l3 3v9H4V2z';
      case 'novel': return 'M3 1h4v14H3zM9 1h4v14H9z';
      case 'long-novel': return 'M1 1h3v14H1zM5 1h3v14H5zM9 1h3v14H9zM13 3v10';
      case 'short-story': return 'M4 1h8l2 2v11H4V1zM6 5h4M6 7h5M6 9h3';
      case 'screenplay': return 'M3 1h10v14H3zM5 4h6M5 6h4M5 8h6M5 10h3M5 12h5';
      case 'blog': return 'M2 3h12v2H2zM2 7h8v1H2zM2 10h10v1H2zM2 13h6v1H2z';
      case 'journal': return 'M3 1h10v14H3zM6 4h4M6 7h4M6 10h4';
      default: return 'M4 2h5l3 3v9H4V2z';
    }
  }

  onMount(async () => {
    nameInput?.focus();
    nameInput?.select();
    const [parentResult, templatesResult] = await Promise.allSettled([
      useLibrary ? libraryParentDir() : homeDir().then((home) => `${home.replace(/[\\/]$/, '')}/Documents`),
      commands.listTemplates(),
    ]);
    if (parentResult.status === 'fulfilled') {
      parentDir = parentResult.value;
    } else if (useLibrary) {
      error = parentResult.reason instanceof Error ? parentResult.reason.message : String(parentResult.reason);
    }

    const available = templatesResult.status === 'fulfilled'
      && templatesResult.value.status === 'ok'
      ? templatesResult.value.data.filter((template) =>
        template.id !== LITERARY_TEMPLATE_ID && template.id !== BOOK_TRANSLATION_TEMPLATE_ID)
      : [];
    if (!available.some(template => template.id === 'blank')) available.unshift(blank);
    templates = [...available, LITERARY_TEMPLATE, BOOK_TRANSLATION_TEMPLATE];
    if (selectedCategory && !categories.has(selectedCategory)) selectedCategory = null;
    selectedTemplate = filteredTemplates.find(template => template.id === selectedTemplate.id)
      ?? filteredTemplates[0] ?? blank;
  });

  async function libraryParentDir(): Promise<string> {
    const result = await commands.getLibraryPath();
    if (result.status === 'error') throw new Error(t('library.locationFailed', { error: result.error }));
    return result.data;
  }

  async function chooseDirectory() {
    if (useLibrary) return;
    const selected = await openDialog({ directory: true, multiple: false });
    if (selected) {
      parentDir = selected as string;
    }
  }

  async function handleCreate() {
    if (creating) return;
    if (selectedTemplate.id === LITERARY_TEMPLATE_ID) {
      onLiteraryImport();
      return;
    }
    if (selectedTemplate.id === BOOK_TRANSLATION_TEMPLATE_ID) {
      onBookTranslationImport();
      return;
    }
    if (!projectName.trim() || !parentDir.trim()) return;
    creating = true;
    error = '';

    const result = await commands.createProjectFromTemplate(
      selectedTemplate.id,
      projectName.trim(),
      parentDir.trim(),
      i18n.locale,
    );

    if (result.status === 'ok') {
      onProjectCreated(result.data);
      onClose();
    } else {
      error = result.error;
    }
    creating = false;
  }

  /** Closing mid-create would still switch projects when the create finishes. */
  function requestClose() {
    if (!creating) onClose();
  }

  function handleKeydown(e: KeyboardEvent) {
    if (isImeComposing(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      requestClose();
    } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleCreate();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="dialog-backdrop" onclick={requestClose}>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-labelledby="new-project-dialog-title"
    tabindex="-1"
    use:focusTrap
    onclick={(e) => e.stopPropagation()}
  >

    <!-- Header -->
    <div class="dialog-header">
      <h2 class="dialog-title" id="new-project-dialog-title">{t('newProject.title')}</h2>
      <button class="dialog-close-btn" onclick={requestClose} disabled={creating} title={t('newProject.cancel')} aria-label={t('newProject.cancel')}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4l8 8M12 4l-8 8"/></svg>
      </button>
    </div>

    <div class="dialog-body">
      <!-- Left: Category sidebar -->
      <div class="category-sidebar">
        <button
          class="category-item"
          class:category-active={selectedCategory === null}
          aria-pressed={selectedCategory === null}
          onclick={() => chooseCategory(null)}
        >{t('newProject.allTemplates')}</button>
        {#each [...categories.keys()] as cat}
          <button
            class="category-item"
            class:category-active={selectedCategory === cat}
            data-testid="new-project-category-{cat}"
            aria-pressed={selectedCategory === cat}
            onclick={() => chooseCategory(cat)}
          >{categoryLabel(cat)}</button>
        {/each}
      </div>

      <!-- Center: Template grid -->
      <div class="template-grid-wrapper">
        <div class="template-grid">
          {#each filteredTemplates as tpl}
            <button
              class="template-card"
              class:template-selected={selectedTemplate.id === tpl.id}
              data-testid="new-project-template-{tpl.id}"
              aria-pressed={selectedTemplate.id === tpl.id}
              onclick={() => selectedTemplate = tpl}
              ondblclick={handleCreate}
            >
              <div class="template-icon">
                {#if tpl.id === LITERARY_TEMPLATE_ID}
                  <BookOpen size={32} strokeWidth={1.2} />
                {:else if tpl.id === BOOK_TRANSLATION_TEMPLATE_ID}
                  <Languages size={32} strokeWidth={1.2} />
                {:else}
                  <svg width="32" height="32" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2">
                    <path d={templateIcon(tpl.id)} />
                  </svg>
                {/if}
              </div>
              <div class="template-name">{templateName(tpl)}</div>
              {#if !tpl.builtin}
                <div class="template-badge">{t('newProject.custom')}</div>
              {/if}
            </button>
          {/each}
        </div>

        <div class="template-description">
          {templateDescription(selectedTemplate)}
        </div>
      </div>
    </div>

    <!-- Bottom: Project config -->
    <div class="dialog-footer">
      {#if selectedTemplate.id !== LITERARY_TEMPLATE_ID && selectedTemplate.id !== BOOK_TRANSLATION_TEMPLATE_ID}
        <div class="footer-fields">
        <div class="field-row">
          <label class="field-label" for="np-name">{t('newProject.name')}</label>
          <input
            id="np-name"
            bind:this={nameInput}
            bind:value={projectName}
            class="field-input"
            placeholder={t('newProject.namePlaceholder')}
          />
        </div>
        <div class="field-row">
          {#if useLibrary}
            <span class="field-label">{t('newProject.location')}</span>
            <span class="field-static" data-testid="new-project-library-location">{t('library.location')}</span>
          {:else}
            <label class="field-label" for="np-location">{t('newProject.location')}</label>
            <div class="field-input-group">
              <input
                id="np-location"
                bind:value={parentDir}
                class="field-input field-input-path"
                placeholder={t('newProject.locationPlaceholder')}
              />
              <button class="field-browse-btn" onclick={chooseDirectory}>{t('newProject.browse')}</button>
            </div>
          {/if}
        </div>
        </div>
      {/if}
      {#if error}
        <div class="footer-error">{error}</div>
      {/if}

      <div class="footer-actions">
        <button class="btn-cancel" onclick={requestClose} disabled={creating}>{t('newProject.cancel')}</button>
        <button
          class="btn-create"
          onclick={handleCreate}
          disabled={creating || (![LITERARY_TEMPLATE_ID, BOOK_TRANSLATION_TEMPLATE_ID].includes(selectedTemplate.id) && (!projectName.trim() || !parentDir.trim()))}
        >
          {creating
            ? t('newProject.creating')
            : selectedTemplate.id === LITERARY_TEMPLATE_ID
              ? t('literaryImport.continue')
              : selectedTemplate.id === BOOK_TRANSLATION_TEMPLATE_ID
                ? t('translationImport.continue')
                : t('newProject.create')}
        </button>
      </div>
    </div>
  </div>
</div>

<style>
  .dialog-backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.4);
  }

  .dialog {
    width: 680px;
    max-height: 85vh;
    display: flex;
    flex-direction: column;
    border-radius: 10px;
    background: var(--novelist-bg);
    border: 1px solid var(--novelist-border);
    box-shadow: 0 8px 32px rgba(0, 0, 0, 0.15);
    color: var(--novelist-text);
    overflow: hidden;
  }

  .dialog-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 14px 18px 10px;
    border-bottom: 1px solid var(--novelist-border);
  }

  .dialog-title {
    font-size: 1rem;
    font-weight: 600;
    margin: 0;
  }

  .dialog-close-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    transition: background 0.1s;
  }
  .dialog-close-btn:hover {
    background: var(--novelist-bg-secondary);
  }

  .dialog-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  /* Category sidebar */
  .category-sidebar {
    width: 130px;
    flex-shrink: 0;
    padding: 8px;
    border-right: 1px solid var(--novelist-border);
    background: var(--novelist-bg-secondary);
    overflow-y: auto;
  }

  .category-item {
    display: block;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text);
    font-size: 0.78rem;
    text-align: left;
    cursor: pointer;
    transition: background 0.1s;
  }
  .category-item:hover {
    background: var(--novelist-sidebar-hover);
  }
  .category-active {
    background: var(--novelist-sidebar-active) !important;
    color: var(--novelist-accent);
    font-weight: 600;
  }

  /* Template grid */
  .template-grid-wrapper {
    flex: 1;
    display: flex;
    flex-direction: column;
    padding: 12px 16px;
    overflow-y: auto;
    min-height: 200px;
  }

  .template-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
    gap: 10px;
  }

  .template-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 14px 8px 10px;
    border: 2px solid transparent;
    border-radius: 8px;
    background: var(--novelist-bg-secondary);
    cursor: pointer;
    transition: border-color 0.15s, background 0.15s;
    position: relative;
  }
  .template-card:hover {
    border-color: var(--novelist-border);
  }
  .template-selected {
    border-color: var(--novelist-accent) !important;
    background: color-mix(in srgb, var(--novelist-accent) 8%, var(--novelist-bg-secondary));
  }

  .template-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 48px;
    height: 48px;
    border-radius: 8px;
    background: var(--novelist-bg);
    color: var(--novelist-accent);
  }

  .template-name {
    font-size: 0.78rem;
    font-weight: 500;
    text-align: center;
    color: var(--novelist-text);
  }

  .template-badge {
    position: absolute;
    top: 4px;
    right: 4px;
    font-size: 0.6rem;
    padding: 1px 4px;
    border-radius: 3px;
    background: var(--novelist-accent);
    color: var(--novelist-on-accent);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .template-description {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--novelist-border);
    font-size: 0.8rem;
    color: var(--novelist-text-secondary);
    line-height: 1.5;
  }

  /* Footer */
  .dialog-footer {
    padding: 12px 18px 16px;
    border-top: 1px solid var(--novelist-border);
  }

  .footer-fields {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-bottom: 12px;
  }

  .field-row {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .field-label {
    width: 70px;
    flex-shrink: 0;
    font-size: 0.82rem;
    color: var(--novelist-text-secondary);
    text-align: right;
  }

  .field-input {
    flex: 1;
    padding: 6px 10px;
    border: 1px solid var(--novelist-border);
    border-radius: 5px;
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    font-size: 0.85rem;
    outline: none;
    transition: border-color 0.15s;
  }
  .field-input:focus {
    border-color: var(--novelist-accent);
  }

  .field-input-group {
    display: flex;
    flex: 1;
    gap: 6px;
  }
  .field-input-path {
    min-width: 0;
  }

  .field-browse-btn {
    flex-shrink: 0;
    padding: 6px 12px;
    border: 1px solid var(--novelist-border);
    border-radius: 5px;
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    font-size: 0.78rem;
    cursor: pointer;
    transition: border-color 0.1s;
  }
  .field-browse-btn:hover {
    border-color: var(--novelist-accent);
  }

  .footer-error {
    font-size: 0.78rem;
    color: #e5484d;
    margin-bottom: 8px;
  }

  .footer-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }

  .btn-cancel {
    padding: 6px 16px;
    border: 1px solid var(--novelist-border);
    border-radius: 5px;
    background: transparent;
    color: var(--novelist-text-secondary);
    font-size: 0.85rem;
    cursor: pointer;
    transition: border-color 0.1s;
  }
  .btn-cancel:hover {
    border-color: var(--novelist-text-secondary);
  }

  .btn-create {
    padding: 6px 20px;
    border: none;
    border-radius: 5px;
    background: var(--novelist-accent);
    color: var(--novelist-on-accent);
    font-size: 0.85rem;
    font-weight: 500;
    cursor: pointer;
    transition: opacity 0.1s;
  }
  .btn-create:hover {
    opacity: 0.85;
  }
  .btn-create:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .field-static {
    flex: 1;
    min-width: 0;
    font-size: 0.85rem;
    color: var(--novelist-text);
  }

  /* Mobile: the backdrop tracks the visual viewport so the keyboard never covers the dialog. */
  :global(html[data-mobile='true']) .dialog-backdrop {
    top: var(--novelist-vv-top, 0px);
    bottom: auto;
    height: var(--novelist-vv-height, 100dvh);
  }
  :global(html[data-layout='tablet']) .dialog-backdrop {
    padding: var(--novelist-dialog-inset);
  }
  :global(html[data-layout='tablet']) .dialog {
    width: min(680px, 100%);
    max-height: 100%;
  }

  /* Phone: full-screen sheet; the category column becomes a chip strip. */
  :global(html[data-layout='phone']) .dialog {
    width: 100%;
    height: 100%;
    max-height: none;
    box-sizing: border-box;
    padding: var(--novelist-safe-top, 0px) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
    border: 0;
    border-radius: 0;
    box-shadow: none;
  }
  :global(html[data-layout='phone']) .dialog-body {
    flex-direction: column;
  }
  :global(html[data-layout='phone']) .category-sidebar {
    width: auto;
    display: flex;
    gap: 6px;
    padding: 8px 12px;
    overflow-x: auto;
    overflow-y: hidden;
    border-right: 0;
    border-bottom: 1px solid var(--novelist-border);
    scrollbar-width: none;
  }
  :global(html[data-layout='phone']) .category-item {
    width: auto;
    flex: 0 0 auto;
    white-space: nowrap;
    border: 1px solid var(--novelist-border);
    border-radius: 999px;
  }
  :global(html[data-layout='phone']) .category-active {
    border-color: var(--novelist-accent);
  }
  :global(html[data-layout='phone']) .template-grid-wrapper {
    min-height: 0;
    padding: 12px;
  }
  :global(html[data-layout='phone']) .template-grid {
    grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
  }
  :global(html[data-layout='phone']) .dialog-footer {
    padding: 10px 12px 12px;
  }
  :global(html[data-layout='phone']) .field-row {
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
  }
  :global(html[data-layout='phone']) .field-label {
    width: auto;
    text-align: left;
  }
  :global(html[data-layout='phone']) .btn-cancel,
  :global(html[data-layout='phone']) .btn-create {
    flex: 1;
  }

  /* Touch targets on phones and tablets (16px inputs avoid iOS focus zoom). */
  :global(html[data-mobile='true']) .dialog-close-btn {
    width: 44px;
    height: 44px;
  }
  :global(html[data-mobile='true']) .category-item,
  :global(html[data-mobile='true']) .btn-cancel,
  :global(html[data-mobile='true']) .btn-create {
    min-height: 44px;
  }
  :global(html[data-mobile='true']) .field-input {
    min-height: 44px;
    font-size: 16px;
  }
  :global(html[data-mobile='true']) .field-static {
    min-height: 44px;
    display: flex;
    align-items: center;
  }
</style>
