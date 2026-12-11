<script lang="ts">
  import { aiTalkSettings, EXTRA_PROVIDER_TEMPLATES, PROVIDER_TEMPLATES } from './settings.svelte';
  import { aiTalkAutoClose, AI_TALK_AUTO_CLOSE_OPTIONS, type AiTalkAutoClose } from './sessions.svelte';
  import { buildChatRequest, formatAiError, requiresApiKey } from './openai';
  import { aiStream, startAiStream } from './host';
  import { promptPresets } from './presets.svelte';
  import PromptPresetManager from './PromptPresetManager.svelte';
  import { t } from '$lib/i18n';
  import SettingsSwitch from '$lib/components/SettingsSwitch.svelte';

  let { compact = false }: { compact?: boolean } = $props();

  let showAdd = $state(false);
  let pendingDelete = $state<string | null>(null);
  let showKey = $state(false);
  let testing = $state(false);
  let testResult = $state<{ ok: boolean; text: string } | null>(null);

  const ALL_TEMPLATES = [...PROVIDER_TEMPLATES, ...EXTRA_PROVIDER_TEMPLATES];

  function addProfile(templateId?: string) {
    aiTalkSettings.addProfile(templateId);
    showAdd = false;
    pendingDelete = null;
    showKey = false;
    testResult = null;
  }

  function selectProfile(id: string) {
    aiTalkSettings.update({ activeProfileId: id });
    pendingDelete = null;
    showKey = false;
    showAdd = false;
    testResult = null;
  }

  function duplicateProfile() {
    aiTalkSettings.saveAsNewProfile();
    pendingDelete = null;
    showKey = false;
    showAdd = false;
    testResult = null;
  }

  async function testConnection() {
    if (testing) return;
    const baseUrl = aiTalkSettings.value.baseUrl.trim();
    const apiKey = aiTalkSettings.value.apiKey;
    const model = aiTalkSettings.value.model.trim();
    if (!baseUrl || !model) {
      testResult = { ok: false, text: t('settings.aiTalk.testFailed', { reason: 'Base URL and Model are required' }) };
      return;
    }
    if (requiresApiKey(baseUrl) && !apiKey.trim()) {
      testResult = { ok: false, text: t('settings.aiTalk.testFailed', { reason: t('aiTalk.missingApiKey') }) };
      return;
    }
    testing = true;
    testResult = null;
    const started = performance.now();
    try {
      const req = buildChatRequest({
        baseUrl,
        apiKey,
        model,
        temperature: aiTalkSettings.value.temperature,
        messages: [{ role: 'user', content: 'Hi' }],
        stream: false,
        maxTokens: 1,
      });
      const streamId = await startAiStream(req);
      let failed: string | null = null;
      let sawPayload = false;
      for await (const ev of aiStream(streamId)) {
        if (ev.kind === 'error') {
          failed = formatAiError(ev.message, ev.status);
          break;
        }
        if (ev.kind === 'chunk') {
          sawPayload = true;
          try {
            const parsed = JSON.parse(ev.data) as { error?: { message?: string } | string };
            if (parsed?.error) {
              failed = formatAiError(ev.data);
              break;
            }
          } catch {
            // Non-JSON chunk still arrived; treat HTTP 200 payload as reachable.
          }
        }
      }
      if (failed) {
        testResult = { ok: false, text: t('settings.aiTalk.testFailed', { reason: failed }) };
      } else if (sawPayload) {
        const ms = Math.max(1, Math.round(performance.now() - started));
        testResult = { ok: true, text: t('settings.aiTalk.testOk', { ms }) };
      } else {
        testResult = { ok: false, text: t('settings.aiTalk.testFailed', { reason: 'Empty response' }) };
      }
    } catch (e) {
      testResult = {
        ok: false,
        text: t('settings.aiTalk.testFailed', { reason: formatAiError(e instanceof Error ? e.message : String(e)) }),
      };
    } finally {
      testing = false;
    }
  }

  let activeProfile = $derived(
    aiTalkSettings.value.profiles.find((p) => p.id === aiTalkSettings.value.activeProfileId),
  );
</script>

<div class="ai-talk-settings" class:compact data-testid="ai-talk-settings">
  <div class="profiles full">
    <h4 class="section-label">{t('settings.aiTalk.providerProfile')}</h4>
    {#each aiTalkSettings.value.profiles as p (p.id)}
      <button
        type="button"
        class="provider-chip"
        class:active={p.id === aiTalkSettings.value.activeProfileId}
        aria-pressed={p.id === aiTalkSettings.value.activeProfileId}
        data-testid="ai-talk-profile-{p.id}"
        onclick={() => selectProfile(p.id)}
        title="{p.baseUrl} · {p.model}"
      >{p.label}</button>
    {/each}
    <button type="button" class="provider-chip add" data-testid="ai-talk-profile-add"
      aria-expanded={showAdd} onclick={() => showAdd = !showAdd}
    >{t('settings.aiTalk.profileAdd')}</button>
  </div>
  {#if showAdd}
    <div class="add-options full" data-testid="ai-talk-profile-templates">
      {#each ALL_TEMPLATES as template}
        <button type="button" class="novelist-btn novelist-btn-ghost"
          data-testid="ai-talk-template-{template.id}" onclick={() => addProfile(template.id)}
        >{template.label}</button>
      {/each}
      <button type="button" class="novelist-btn novelist-btn-ghost"
        data-testid="ai-talk-template-custom" onclick={() => addProfile()}
      >{t('settings.aiTalk.profileCustom')}</button>
    </div>
  {/if}
  {#if activeProfile}
    <div class="profile-actions full">
      <input type="text" class="profile-name" data-testid="ai-talk-profile-name"
        aria-label={t('settings.aiTalk.profileName')} placeholder={t('settings.aiTalk.profileName')}
        value={activeProfile.label}
        onchange={(e) => aiTalkSettings.renameProfile(activeProfile.id, e.currentTarget.value)}
      />
      <button type="button" class="novelist-btn novelist-btn-ghost"
        data-testid="ai-talk-test-connection" disabled={testing} onclick={testConnection}
      >{testing ? t('settings.aiTalk.testing') : t('settings.aiTalk.testConnection')}</button>
      <button type="button" class="novelist-btn novelist-btn-ghost"
        data-testid="ai-talk-profile-duplicate" onclick={duplicateProfile}
      >{t('settings.aiTalk.profileDuplicate')}</button>
      <button type="button" class="novelist-btn novelist-btn-ghost danger"
        data-testid="ai-talk-profile-delete" onclick={() => pendingDelete = activeProfile.id}
      >{t('settings.aiTalk.profileDelete')}</button>
    </div>
    {#if testResult}
      <p class="hint test-status" class:ok={testResult.ok} class:err={!testResult.ok} data-testid="ai-talk-test-result">{testResult.text}</p>
    {/if}
    {#if pendingDelete === activeProfile.id}
      <div class="delete-confirm full" role="group" aria-label={t('settings.aiTalk.profileDelete')}>
        <p>{t('settings.aiTalk.profileDeleteConfirm', { name: activeProfile.label })}</p>
        <button type="button" class="novelist-btn danger" data-testid="ai-talk-profile-delete-confirm"
          onclick={() => { aiTalkSettings.deleteProfile(activeProfile.id); pendingDelete = null; showKey = false; testResult = null; }}
        >{t('settings.aiTalk.profileDelete')}</button>
        <button type="button" class="novelist-btn novelist-btn-ghost" onclick={() => pendingDelete = null}
        >{t('aiTalk.cancel')}</button>
      </div>
    {/if}
  <label>
    <span>{t('settings.aiTalk.baseUrl')}</span>
    <input
      type="url"
      data-testid="ai-talk-base-url"
      spellcheck="false"
      value={aiTalkSettings.value.baseUrl}
      oninput={(e) => { testResult = null; aiTalkSettings.update({ baseUrl: e.currentTarget.value }); }}
    />
  </label>
  <label>
    <span>{t('settings.aiTalk.apiKey')}</span>
    <div class="key-field">
    <input
      type={showKey ? 'text' : 'password'}
      data-testid="ai-talk-api-key"
      value={aiTalkSettings.value.apiKey}
      oninput={(e) => { testResult = null; aiTalkSettings.update({ apiKey: e.currentTarget.value }); }}
      placeholder={requiresApiKey(aiTalkSettings.value.baseUrl) ? 'sk-…' : t('settings.aiTalk.apiKeyOptionalLocal')}
      autocomplete="off"
      spellcheck="false"
    />
    <button type="button" class="novelist-btn novelist-btn-ghost" aria-pressed={showKey}
      data-testid="ai-talk-key-visibility"
      onclick={() => showKey = !showKey}
    >{t(showKey ? 'settings.aiTalk.keyHide' : 'settings.aiTalk.keyShow')}</button>
    </div>
  </label>
  <label>
    <span>{t('settings.aiTalk.model')}</span>
    <input
      type="text"
      value={aiTalkSettings.value.model}
      oninput={(e) => { testResult = null; aiTalkSettings.update({ model: e.currentTarget.value }); }}
    />
  </label>
  <label>
    <span>{t('settings.aiTalk.temperature')}</span>
    <input
      type="number"
      step="0.1"
      min="0"
      max="2"
      value={aiTalkSettings.value.temperature}
      oninput={(e) => aiTalkSettings.update({ temperature: Number(e.currentTarget.value) })}
    />
  </label>
  {:else}
    <p class="hint" data-testid="ai-talk-no-profiles">{t('settings.aiTalk.noProfiles')}</p>
  {/if}
  <h4 class="section-label conversation-heading full">{t('settings.aiTalk.conversationSettings')}</h4>
  <label class="full">
    <span>{t('settings.aiTalk.systemPrompt')}</span>
    <textarea
      rows={compact ? 2 : 4}
      value={aiTalkSettings.value.systemPrompt}
      oninput={(e) => aiTalkSettings.update({ systemPrompt: e.currentTarget.value })}
    ></textarea>
  </label>
  <div class="switch-row">
    <SettingsSwitch
      checked={aiTalkSettings.value.includeCurrentFile}
      label={t('settings.aiTalk.includeCurrentFile')}
      onCheckedChange={(checked) => aiTalkSettings.update({ includeCurrentFile: checked })}
    />
  </div>
  <div class="switch-row">
    <SettingsSwitch
      checked={aiTalkSettings.value.includeSelection}
      label={t('settings.aiTalk.includeSelection')}
      onCheckedChange={(checked) => aiTalkSettings.update({ includeSelection: checked })}
    />
  </div>
  <label class="full">
    <span>{t('settings.aiTalk.autoClose')}</span>
    <select
      data-testid="ai-talk-auto-close"
      value={aiTalkAutoClose.value}
      onchange={(e) => aiTalkAutoClose.set(e.currentTarget.value as AiTalkAutoClose)}
    >
      {#each AI_TALK_AUTO_CLOSE_OPTIONS as option (option)}
        <option value={option}>{t(`settings.aiTalk.autoClose.${option}`)}</option>
      {/each}
    </select>
    <small class="field-hint">{t('settings.aiTalk.autoCloseHint')}</small>
  </label>
  <p class="hint">{t('settings.aiTalk.hint')}</p>
</div>

{#if compact}
  <details class="prompt-presets-wrap compact-presets">
    <summary class="presets-summary">{t('settings.aiTalk.managePresetsToggle', { count: promptPresets.all.length })}</summary>
    <div class="presets-drawer-body">
      <PromptPresetManager />
    </div>
  </details>
{:else}
  <div class="prompt-presets-wrap">
    <PromptPresetManager />
  </div>
{/if}

<style>
  .prompt-presets-wrap {
    margin-top: 12px;
    padding-top: 12px;
    border-top: 1px solid var(--novelist-border);
  }
  .presets-summary {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    color: var(--novelist-text-secondary);
    user-select: none;
  }
  .presets-drawer-body {
    margin-top: 10px;
  }
  .test-status.ok { color: #2da44e; }
  .test-status.err { color: var(--novelist-error, #c43c3c); }
  .ai-talk-settings {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    min-width: 0;
    container-type: inline-size;
    gap: 12px;
  }
  .ai-talk-settings.compact {
    gap: 6px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    color: var(--novelist-text-secondary);
  }
  .full {
    grid-column: 1 / -1;
  }
  .field-hint {
    font-size: 11px;
    color: var(--novelist-text-tertiary, var(--novelist-text-secondary));
  }
  .switch-row {
    grid-column: 1 / -1;
  }
  .add-options, .delete-confirm {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--novelist-border);
    border-radius: 6px;
  }
  .delete-confirm p { flex: 1 0 100%; margin: 0; font-size: 12px; overflow-wrap: anywhere; }
  .danger { color: var(--novelist-error, #c43c3c); }
  button:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible {
    outline: 2px solid var(--novelist-accent);
    outline-offset: 2px;
  }
  .key-field { display: flex; gap: 4px; min-width: 0; }
  .key-field input { flex: 1; width: 0; }
  .profile-actions {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .profile-actions .profile-name {
    flex: 1 1 160px;
    min-width: 0;
  }
  input,
  select,
  textarea {
    min-width: 0;
    background: var(--novelist-bg);
    border: 1px solid var(--novelist-border);
    color: var(--novelist-text);
    padding: 8px 10px;
    border-radius: 6px;
    font: inherit;
    font-size: 13px;
  }
  textarea {
    resize: vertical;
  }
  /* iOS zooms the page when focusing a field under 16px. */
  :global(html[data-mobile='true']) input,
  :global(html[data-mobile='true']) select,
  :global(html[data-mobile='true']) textarea {
    font-size: 16px;
  }
  .hint {
    grid-column: 1 / -1;
    margin: 0;
    font-size: 11px;
    color: var(--novelist-text-secondary);
    line-height: 1.6;
  }
  .profiles {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .section-label {
    flex: 1 0 100%;
    margin: 0;
    font-size: 12px;
    font-weight: 600;
    color: var(--novelist-text-secondary);
  }
  .conversation-heading {
    border-top: 1px solid var(--novelist-border);
    padding-top: 14px;
    margin-top: 4px;
  }
  .provider-chip {
    background: var(--novelist-bg);
    border: 1px solid var(--novelist-border);
    color: var(--novelist-text-secondary);
    min-height: 32px;
    max-width: 100%;
    overflow-wrap: anywhere;
    padding: 4px 10px;
    border-radius: 10px;
    cursor: pointer;
    font-size: 12px;
    transition: background 80ms, color 80ms, border-color 80ms;
  }
  .provider-chip:hover {
    background: color-mix(in srgb, var(--novelist-accent) 15%, var(--novelist-bg));
    color: var(--novelist-accent);
    border-color: color-mix(in srgb, var(--novelist-accent) 50%, transparent);
  }
  .provider-chip.active {
    background: var(--novelist-accent);
    color: var(--novelist-accent-contrast, #fff);
    border-color: var(--novelist-accent);
  }
  .provider-chip.add {
    border-style: dashed;
  }
  @container (max-width: 420px) {
    label { grid-column: 1 / -1; }
  }
  :global(html[data-mobile='true']) button { min-height: 44px; font-size: 16px; }
  :global(html[data-mobile='true']) input,
  :global(html[data-mobile='true']) select { min-height: 44px; }
  :global(html[data-mobile='true']) label,
  :global(html[data-mobile='true']) .section-label { font-size: 16px; }
  :global(html[data-mobile='true']) .hint,
  :global(html[data-mobile='true']) .delete-confirm p { font-size: 14px; }

</style>
