<script lang="ts">
  import { uiStore, type ProseFocusMode, type PageSurfaceMode, type ParagraphStyleMode, type ProseTextAlign } from '$lib/stores/ui.svelte';
  import { bookMetaStore } from '$lib/stores/book-meta.svelte';
  import { builtinThemes, loadCustomThemes } from '$lib/themes';
  import { commandRegistry } from '$lib/stores/commands.svelte';
  import { t } from '$lib/i18n';

  type InspectorSection = 'writing-surface' | 'theme' | null;
  const INSPECTOR_SECTION_KEY = 'novelist:sidebar:inspector-section';

  function loadInitialSection(): InspectorSection {
    try {
      const saved = localStorage.getItem(INSPECTOR_SECTION_KEY);
      if (saved === 'writing-surface' || saved === 'theme') return saved;
    } catch {}
    return null;
  }

  let openSection = $state<InspectorSection>(loadInitialSection());

  /** On touch the sidebar is a drawer over the panel it just opened. */
  function openStats() {
    commandRegistry.execute('toggle-stats');
    uiStore.closeSidebarDrawer();
  }

  function toggleSection(section: Exclude<InspectorSection, null>) {
    openSection = openSection === section ? null : section;
    try {
      if (openSection) localStorage.setItem(INSPECTOR_SECTION_KEY, openSection);
      else localStorage.removeItem(INSPECTOR_SECTION_KEY);
    } catch {}
  }

  const COLUMN_MIN = 520;
  const COLUMN_MAX = 1040;
  const ZOOM_MIN = 13;
  const ZOOM_MAX = 26;

  let columnPct = $derived(
    Math.max(0, Math.min(100, ((uiStore.editorSettings.maxWidth - COLUMN_MIN) / (COLUMN_MAX - COLUMN_MIN)) * 100)),
  );
  let zoomPct = $derived(
    Math.max(0, Math.min(100, ((uiStore.editorSettings.fontSize - ZOOM_MIN) / (ZOOM_MAX - ZOOM_MIN)) * 100)),
  );

  const SPACING_OPTIONS = [
    { value: 1.5, key: '1.5', labelKey: 'surface.spacing.compact' },
    { value: 1.8, key: '1.8', labelKey: 'surface.spacing.comfortable' },
    { value: 2.0, key: '2.0', labelKey: 'surface.spacing.airy' },
  ] as const;

  const JUSTIFY_OPTIONS: Array<{ value: ProseTextAlign; labelKey: string }> = [
    { value: 'left', labelKey: 'surface.justify.left' },
    { value: 'justify', labelKey: 'surface.justify.full' },
  ];

  const PARAGRAPH_OPTIONS: Array<{ value: ParagraphStyleMode; labelKey: string }> = [
    { value: 'spaced', labelKey: 'surface.paragraphs.spaced' },
    { value: 'indented', labelKey: 'surface.paragraphs.indented' },
  ];

  const PAGE_OPTIONS: Array<{ value: PageSurfaceMode; labelKey: string }> = [
    { value: 'flat', labelKey: 'surface.page.flat' },
    { value: 'page', labelKey: 'surface.page.sheet' },
  ];

  const FOCUS_OPTIONS: Array<{ value: ProseFocusMode; labelKey: string }> = [
    { value: 'off', labelKey: 'surface.focus.off' },
    { value: 'paragraph', labelKey: 'surface.focus.paragraph' },
    { value: 'sentence', labelKey: 'surface.focus.sentence' },
    { value: 'both', labelKey: 'surface.focus.both' },
  ];

  let allThemes = $derived([
    { id: 'system', name: t('sidebar.drawer.themeSystem'), bg: '#faf8f4', accent: '#9e553e' },
    ...builtinThemes.map(th => ({
      id: th.id,
      name: th.name,
      bg: th.vars['--novelist-bg'] ?? '#faf8f4',
      accent: th.vars['--novelist-accent'] ?? '#9e553e',
    })),
    ...loadCustomThemes().map(th => ({
      id: th.id,
      name: th.name,
      bg: th.vars['--novelist-bg'] ?? '#faf8f4',
      accent: th.vars['--novelist-accent'] ?? '#9e553e',
    })),
  ]);

  function toggleTypewriterGuide() {
    const nextGuide = !uiStore.editorSettings.typewriterGuide;
    if (nextGuide && !uiStore.editorSettings.typewriterMode) {
      uiStore.updateEditorSettings({ typewriterMode: true, typewriterGuide: true });
    } else {
      uiStore.updateEditorSettings({ typewriterGuide: nextGuide });
    }
  }
</script>

<div class="sidebar-inspector">
  <!-- 1. WRITING SURFACE -->
  <section class="drawer-section" data-testid="sidebar-drawer-writing-surface">
    <button
      type="button"
      class="drawer-header"
      data-testid="sidebar-drawer-toggle-writing-surface"
      aria-expanded={openSection === 'writing-surface'}
      onclick={() => toggleSection('writing-surface')}
    >
      <svg class="drawer-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d={openSection === 'writing-surface' ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
      </svg>
      <span>{t('sidebar.drawer.writingSurface')}</span>
    </button>
    {#if openSection === 'writing-surface'}
      <div class="drawer-body">
        <p class="surface-caption">{t('surface.caption')}</p>

        <div class="surface-group">
          <div class="surface-group-label">{t('surface.group.dimensions')}</div>
          <label class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="2" y="3.5" width="12" height="9" rx="1.5" />
                <path d="M5 8h6M6.5 6.5L5 8l1.5 1.5M9.5 6.5L11 8l-1.5 1.5" />
              </svg>
              <span>{t('surface.column')}</span>
            </span>
            <input
              type="range"
              class="surface-slider"
              data-testid="surface-slider-column"
              min={COLUMN_MIN}
              max={COLUMN_MAX}
              step="20"
              value={Math.max(COLUMN_MIN, Math.min(COLUMN_MAX, uiStore.editorSettings.maxWidth))}
              style="--slider-pct: {columnPct}%;"
              aria-label={t('surface.column')}
              oninput={(e) => uiStore.updateEditorSettings({ maxWidth: Number((e.currentTarget as HTMLInputElement).value) })}
            />
          </label>
          <label class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="7" cy="7" r="4.2" />
                <path d="M10.2 10.2L13.5 13.5" />
              </svg>
              <span>{t('surface.zoom')}</span>
            </span>
            <input
              type="range"
              class="surface-slider"
              data-testid="surface-slider-zoom"
              min={ZOOM_MIN}
              max={ZOOM_MAX}
              step="1"
              value={Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, uiStore.editorSettings.fontSize))}
              style="--slider-pct: {zoomPct}%;"
              aria-label={t('surface.zoom')}
              oninput={(e) => uiStore.updateEditorSettings({ fontSize: Number((e.currentTarget as HTMLInputElement).value) })}
            />
          </label>
        </div>

        <div class="surface-group">
          <div class="surface-group-label">{t('surface.group.formatting')}</div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true">
                <path d="M3 4v8M2 5.5L3 4l1 1.5M2 10.5L3 12l1-1.5M7 4.5h6M7 8h6M7 11.5h6" />
              </svg>
              <span>{t('surface.spacing')}</span>
            </span>
            <div class="surface-seg-group">
              {#each SPACING_OPTIONS as opt (opt.key)}
                {@const active = Math.abs(uiStore.editorSettings.lineHeight - opt.value) < 0.05}
                <button
                  type="button"
                  class="surface-seg-btn"
                  class:surface-seg-active={active}
                  data-testid="surface-spacing-{opt.key}"
                  title={t(opt.labelKey)}
                  aria-label={t(opt.labelKey)}
                  aria-pressed={active}
                  onclick={() => uiStore.updateEditorSettings({ lineHeight: opt.value })}
                >
                  {#if opt.key === '1.5'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 5h10M3 8h10M3 11h10" /></svg>
                  {:else if opt.key === '1.8'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 3.5h10M3 8h10M3 12.5h10" /></svg>
                  {:else}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 2.5h10M3 6.2h10M3 9.8h10M3 13.5h10" /></svg>
                  {/if}
                </button>
              {/each}
            </div>
          </div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true">
                <path d="M3 3v10M6 5h7M6 8h5M6 11h6" />
              </svg>
              <span>{t('surface.justify')}</span>
            </span>
            <div class="surface-seg-group">
              {#each JUSTIFY_OPTIONS as opt (opt.value)}
                {@const active = uiStore.editorSettings.textAlign === opt.value}
                <button
                  type="button"
                  class="surface-seg-btn"
                  class:surface-seg-active={active}
                  data-testid="surface-justify-{opt.value}"
                  title={t(opt.labelKey)}
                  aria-label={t(opt.labelKey)}
                  aria-pressed={active}
                  onclick={() => uiStore.updateEditorSettings({ textAlign: opt.value })}
                >
                  {#if opt.value === 'left'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10M3 7h7M3 10h9M3 13h6" /></svg>
                  {:else}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10M3 7h10M3 10h10M3 13h10" /></svg>
                  {/if}
                </button>
              {/each}
            </div>
          </div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M10.5 3v10M8 3v10M8 3H6.5a2.5 2.5 0 0 0 0 5H8M10.5 3H12" />
              </svg>
              <span>{t('surface.paragraphs')}</span>
            </span>
            <div class="surface-seg-group">
              {#each PARAGRAPH_OPTIONS as opt (opt.value)}
                {@const active = uiStore.editorSettings.paragraphStyle === opt.value}
                <button
                  type="button"
                  class="surface-seg-btn"
                  class:surface-seg-active={active}
                  data-testid="surface-paragraphs-{opt.value}"
                  title={t(opt.labelKey)}
                  aria-label={t(opt.labelKey)}
                  aria-pressed={active}
                  onclick={() => uiStore.updateEditorSettings({ paragraphStyle: opt.value })}
                >
                  {#if opt.value === 'spaced'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10M3 6.8h8M3 10.2h10M3 13h7" /></svg>
                  {:else}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M6 4h7M3 6.8h10M6 10.2h7M3 13h10" /></svg>
                  {/if}
                </button>
              {/each}
            </div>
          </div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3.5" y="2" width="9" height="12" rx="1.2" />
              </svg>
              <span>{t('surface.page')}</span>
            </span>
            <div class="surface-seg-group">
              {#each PAGE_OPTIONS as opt (opt.value)}
                {@const active = uiStore.editorSettings.pageMode === opt.value}
                <button
                  type="button"
                  class="surface-seg-btn"
                  class:surface-seg-active={active}
                  data-testid="surface-page-{opt.value}"
                  title={t(opt.labelKey)}
                  aria-label={t(opt.labelKey)}
                  aria-pressed={active}
                  onclick={() => uiStore.updateEditorSettings({ pageMode: opt.value })}
                >
                  {#if opt.value === 'flat'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10M3 7h10M3 10h10M3 13h7" /></svg>
                  {:else}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="2" width="10" height="12" rx="1.2" /><path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3.5" /></svg>
                  {/if}
                </button>
              {/each}
            </div>
          </div>
        </div>

        <div class="surface-group">
          <div class="surface-group-label">{t('surface.group.aids')}</div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z" />
                <circle cx="8" cy="8" r="1.6" />
              </svg>
              <span>{t('surface.focus')}</span>
            </span>
            <div class="surface-seg-group">
              {#each FOCUS_OPTIONS as opt (opt.value)}
                {@const active = uiStore.editorSettings.focusMode === opt.value}
                <button
                  type="button"
                  class="surface-seg-btn"
                  class:surface-seg-active={active}
                  data-testid="surface-focus-{opt.value}"
                  title={t(opt.labelKey)}
                  aria-label={t(opt.labelKey)}
                  aria-pressed={active}
                  onclick={() => uiStore.updateEditorSettings({ focusMode: opt.value })}
                >
                  {#if opt.value === 'off'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4.5h10M3 8h10M3 11.5h10" opacity="0.65" /></svg>
                  {:else if opt.value === 'paragraph'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10" opacity="0.35" /><path d="M3 7.5h10M3 10h8" /><path d="M3 13h10" opacity="0.35" /></svg>
                  {:else if opt.value === 'sentence'}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10" opacity="0.35" /><path d="M3 8h10" /><path d="M3 12h10" opacity="0.35" /></svg>
                  {:else}
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4h10" opacity="0.3" /><path d="M3 7.5h10" /><path d="M3 10h8" opacity="0.6" /><path d="M3 13h10" opacity="0.3" /></svg>
                  {/if}
                </button>
              {/each}
            </div>
          </div>

          <div class="surface-row">
            <span class="surface-label-wrap">
              <svg class="surface-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <rect x="3" y="8" width="10" height="5" rx="1" />
                <path d="M5 8V4h6v4M5.5 10.5h5" />
              </svg>
              <span>{t('surface.typewriter')}</span>
            </span>
            <div class="surface-seg-group">
              <button
                type="button"
                class="surface-seg-btn"
                class:surface-seg-active={uiStore.editorSettings.typewriterMode}
                data-testid="surface-typewriter-toggle"
                title={t('surface.typewriter.toggle')}
                aria-label={t('surface.typewriter.toggle')}
                aria-pressed={uiStore.editorSettings.typewriterMode}
                onclick={() => uiStore.updateEditorSettings({ typewriterMode: !uiStore.editorSettings.typewriterMode })}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
                  <path d="M3 4.5h10" opacity="0.4" />
                  <path d="M3 8h10" />
                  <path d="M3 11.5h10" opacity="0.4" />
                </svg>
              </button>
              <button
                type="button"
                class="surface-seg-btn"
                class:surface-seg-active={uiStore.editorSettings.typewriterMode && uiStore.editorSettings.typewriterGuide}
                data-testid="surface-typewriter-guide"
                title={t('surface.typewriter.guide')}
                aria-label={t('surface.typewriter.guide')}
                aria-pressed={uiStore.editorSettings.typewriterMode && uiStore.editorSettings.typewriterGuide}
                onclick={toggleTypewriterGuide}
              >
                <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
                  <path d="M2 8h3M11 8h3" stroke-dasharray="1.5 1.5" />
                  <path d="M8 3.5v9M6.5 5L8 3.5 9.5 5M6.5 11L8 12.5 9.5 11" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>
    {/if}
  </section>

  <!-- 2. THEME -->
  <section class="drawer-section" data-testid="sidebar-drawer-theme">
    <button
      type="button"
      class="drawer-header"
      data-testid="sidebar-drawer-toggle-theme"
      aria-expanded={openSection === 'theme'}
      onclick={() => toggleSection('theme')}
    >
      <svg class="drawer-chevron" width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d={openSection === 'theme' ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4'} />
      </svg>
      <span>{t('sidebar.drawer.theme')}</span>
    </button>
    {#if openSection === 'theme'}
      <div class="drawer-body drawer-theme-grid">
        {#each allThemes as th (th.id)}
          {@const active = uiStore.themeId === th.id}
          <button
            type="button"
            class="theme-swatch-pill"
            class:theme-swatch-active={active}
            data-testid="sidebar-theme-{th.id}"
            aria-pressed={active}
            onclick={() => uiStore.setTheme(th.id)}
          >
            <span class="theme-dots" aria-hidden="true">
              <span class="theme-dot-bg" style="background: {th.bg};"></span>
              <span class="theme-dot-accent" style="background: {th.accent};"></span>
            </span>
            <span class="theme-swatch-name">{th.name}</span>
          </button>
        {/each}
      </div>
    {/if}
  </section>

  <!-- Daily word-count footer -->
  <div class="daily-footer" data-testid="sidebar-daily-footer">
    <span class="daily-words">{t('sidebar.wordsToday', { count: bookMetaStore.todayWords.toLocaleString() })}</span>
    <div class="daily-actions">
      <button
        type="button"
        class="daily-icon-btn"
        class:daily-icon-active={uiStore.statsVisible}
        data-testid="sidebar-stats-btn"
        title={t('command.toggleStats')}
        aria-label={t('command.toggleStats')}
        aria-pressed={uiStore.statsVisible}
        onclick={openStats}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
          <path d="M3.5 12V8.5M8 12V4.5M12.5 12V6.5" />
        </svg>
      </button>
      <button
        type="button"
        class="daily-icon-btn"
        data-testid="sidebar-settings-btn"
        title={t('sidebar.preferences')}
        aria-label={t('sidebar.preferences')}
        onclick={() => uiStore.openSettings()}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="8" cy="8" r="2.2" />
          <path d="M8 2.2v1.3M8 12.5v1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M2.2 8h1.3M12.5 8h1.3M3.9 12.1l.9-.9M11.2 4.8l.9-.9" />
        </svg>
      </button>
    </div>
  </div>
</div>

<style>
  .sidebar-inspector {
    flex-shrink: 0;
    background: var(--novelist-sidebar-bg);
    -webkit-app-region: no-drag;
  }
  .drawer-section {
    border-top: 1px solid var(--novelist-border);
  }
  .drawer-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 9px 12px;
    border: none;
    background: transparent;
    color: var(--novelist-text-secondary);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: none;
    text-align: left;
    cursor: pointer;
    transition: background 80ms ease, color 80ms ease;
  }
  .drawer-header:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-text);
  }
  .drawer-chevron {
    flex-shrink: 0;
    opacity: 0.75;
  }
  .drawer-body {
    padding: 2px 12px 12px;
    max-height: min(46vh, 380px);
    overflow-y: auto;
  }

  .surface-caption {
    margin: 0 0 10px;
    font-size: 11px;
    line-height: 1.4;
    color: var(--novelist-text-secondary);
  }
  .surface-group {
    margin-bottom: 10px;
  }
  .surface-group:last-child {
    margin-bottom: 0;
  }
  .surface-group-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--novelist-heading-color, var(--novelist-text));
    margin-bottom: 6px;
  }
  .surface-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 28px;
  }
  .surface-label-wrap {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--novelist-text-secondary);
    white-space: nowrap;
  }
  .surface-row-icon {
    flex-shrink: 0;
    opacity: 0.78;
  }

  /* Custom terracotta range slider matching Ishmael */
  .surface-slider {
    -webkit-appearance: none;
    appearance: none;
    flex: 1;
    min-width: 84px;
    max-width: 124px;
    height: 3px;
    border-radius: 999px;
    background: linear-gradient(
      to right,
      var(--novelist-accent) 0%,
      var(--novelist-accent) var(--slider-pct, 50%),
      var(--novelist-border) var(--slider-pct, 50%),
      var(--novelist-border) 100%
    );
    cursor: pointer;
  }
  .surface-slider::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: var(--novelist-accent);
    border: 1.5px solid var(--novelist-sheet-bg, var(--novelist-bg));
    box-shadow: 0 1px 2px rgba(26, 25, 23, 0.22);
    cursor: pointer;
  }
  .surface-slider::-moz-range-thumb {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: var(--novelist-accent);
    border: 1.5px solid var(--novelist-sheet-bg, var(--novelist-bg));
    box-shadow: 0 1px 2px rgba(26, 25, 23, 0.22);
    cursor: pointer;
  }

  .surface-seg-group {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  .surface-seg-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid transparent;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    transition: background 80ms ease, color 80ms ease, border-color 80ms ease;
  }
  .surface-seg-btn:hover {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-text);
  }
  .surface-seg-active,
  .surface-seg-active:hover {
    border-color: var(--novelist-accent);
    background: color-mix(in srgb, var(--novelist-accent) 12%, transparent);
    color: var(--novelist-accent);
  }

  /* Theme picker grid */
  .drawer-theme-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    padding-top: 4px;
  }
  .theme-swatch-pill {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 8px;
    border: 1px solid var(--novelist-border);
    border-radius: 6px;
    background: var(--novelist-sheet-bg, var(--novelist-bg));
    color: var(--novelist-text);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    transition: border-color 100ms ease, background 100ms ease;
  }
  .theme-swatch-pill:hover {
    border-color: color-mix(in srgb, var(--novelist-accent) 55%, var(--novelist-border));
  }
  .theme-swatch-active {
    border-color: var(--novelist-accent);
    background: color-mix(in srgb, var(--novelist-accent) 10%, var(--novelist-sheet-bg, var(--novelist-bg)));
    font-weight: 500;
  }
  .theme-dots {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }
  .theme-dot-bg {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 1px solid rgba(128, 128, 128, 0.25);
  }
  .theme-dot-accent {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    margin-left: -4px;
    border: 1px solid rgba(255, 255, 255, 0.6);
  }
  .theme-swatch-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Daily footer */
  .daily-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--novelist-border);
    font-size: 12px;
    color: var(--novelist-text-secondary);
    font-variant-numeric: tabular-nums;
  }
  .daily-words {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .daily-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  .daily-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--novelist-text-tertiary);
    cursor: pointer;
    transition: background 80ms ease, color 80ms ease;
  }
  .daily-icon-btn:hover,
  .daily-icon-active {
    background: var(--novelist-sidebar-hover);
    color: var(--novelist-accent);
  }

  @media (pointer: coarse) {
    .drawer-header,
    .theme-swatch-pill,
    .surface-row {
      min-height: var(--novelist-touch-target);
    }
    .drawer-header,
    .surface-label-wrap,
    .theme-swatch-pill,
    .daily-footer {
      font-size: 14px;
    }
    .surface-caption,
    .surface-group-label {
      font-size: 13px;
    }
    /* Rows with more segments than a narrow sidebar holds wrap below their label. */
    .surface-row {
      flex-wrap: wrap;
    }
    .surface-seg-group {
      gap: 0;
      margin-left: auto;
    }
    .surface-seg-btn,
    .daily-icon-btn {
      width: var(--novelist-touch-target);
      height: var(--novelist-touch-target);
    }
    .surface-seg-btn svg,
    .daily-icon-btn svg {
      width: 18px;
      height: 18px;
    }
    .daily-footer {
      padding-block: 0;
      padding-right: 4px;
    }
    /* The whole row height drags; the visible track stays thin. */
    .surface-slider {
      height: var(--novelist-touch-target);
      max-width: 180px;
      border-radius: 0;
      background-position: center;
      background-repeat: no-repeat;
      background-size: 100% 4px;
      touch-action: pan-y;
    }
    .surface-slider::-webkit-slider-thumb {
      width: 24px;
      height: 24px;
    }
  }
</style>
