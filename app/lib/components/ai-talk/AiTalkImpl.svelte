<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { aiTalkSettings } from './settings.svelte';
  import {
    getEditorSnapshot,
    replaceEditorRange,
    replaceEditorRanges,
    insertIntoActiveEditor,
    startAiStream,
    cancelAiStream,
    aiStream,
    type EditorSnapshot,
  } from './host';
  import { buildChatRequest, formatAiError, parseChatChunk, requiresApiKey } from './openai';
  import { cancelPendingStreams } from './cleanup';
  import { collectCompactionSummary, type CompactionResult } from './compact';
  import {
    assembleChatMessages,
    cleanAssistantTextForCopy,
    estimateTurnContextTokens,
    type TurnAttachmentRecord,
  } from './prompt-assembly';
  import { pendingAiTalkAction } from './pending-action.svelte';
  import AiTalkSettings from './AiTalkSettings.svelte';
  import SessionTabs from '$lib/components/ai-shared/SessionTabs.svelte';
  import AiComposer from '$lib/components/ai-shared/AiComposer.svelte';
  import AiEditSuggestionCard from '$lib/components/ai-shared/AiEditSuggestionCard.svelte';
  import {
    locateSuggestion,
    splitEditSuggestionsForDisplay,
    type EditSuggestion,
    type SuggestionStatus,
  } from '$lib/components/ai-shared/edit-suggestions';
  import {
    attachmentToContextItem,
    createAttachmentFromContext,
    type AiContextAttachment,
  } from '$lib/components/ai-shared/attachments';
  import {
    reduceSelectionSuggestion,
    type SelectionSuggestionState,
  } from '$lib/components/ai-shared/selection-state';
  import {
    BUILTIN_SKILLS,
    commandInstruction,
    parseSkillTokens,
    parseSlashCommand,
    resolveFolderSummaryContext,
    resolveMentionContexts,
    skillAssetsForTokens,
    stripMentionTokens,
    stripSkillTokens,
  } from '$lib/components/ai-shared/context';
  import {
    deleteAiSession,
    listAiPromptAssets,
    listAiSessions,
    readAiSession,
    writeAiMemory,
    writeAiSession,
    type AiPromptAsset,
  } from '$lib/components/ai-shared/persistence';
  import { aiChatBasename, saveAiChat } from '$lib/services/ai-chat';
  import {
    aiTalkAutoClose,
    aiTalkSessions,
    partitionIdleSessions,
    type DisplayMessage,
    type TalkSession,
  } from './sessions.svelte';
  import { AiProjectLifecycle, type AiProjectToken } from '$lib/components/ai-shared/project-lifecycle';
  import { promptPresets } from './presets.svelte';
  import { commands } from '$lib/ipc/commands';
  import { projectStore, type FileNode } from '$lib/stores/project.svelte';
  import { tabsStore } from '$lib/stores/tabs.svelte';
  import { renderChatMarkdown } from '$lib/components/ai-shared/chat-markdown';
  import { t } from '$lib/i18n';
  import { platform } from '$lib/stores/platform.svelte';
  import Brain from '@lucide/svelte/icons/brain';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Copy from '@lucide/svelte/icons/copy';
  import Check from '@lucide/svelte/icons/check';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Pencil from '@lucide/svelte/icons/pencil';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import Save from '@lucide/svelte/icons/save';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Bookmark from '@lucide/svelte/icons/bookmark';
  import ListChevronsDownUp from '@lucide/svelte/icons/list-chevrons-down-up';
  import Settings2 from '@lucide/svelte/icons/settings-2';
  import Feather from '@lucide/svelte/icons/feather';
  import Sparkles from '@lucide/svelte/icons/sparkles';
  import History from '@lucide/svelte/icons/history';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import CornerDownLeft from '@lucide/svelte/icons/corner-down-left';
  import FileText from '@lucide/svelte/icons/file-text';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import Plug from '@lucide/svelte/icons/plug';
  import Undo2 from '@lucide/svelte/icons/undo-2';

  let settingsOpen = $state(false);
  let saveStatus = $state<string | null>(null); // brief toast after saving
  let statusTimer: ReturnType<typeof setTimeout> | null = null;
  let undoSnapshot = $state<{ label: string; restore: () => Promise<void> } | null>(null);
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  let attachments = $state<AiContextAttachment[]>([]);
  let projectMemory = $state<AiPromptAsset | null>(null);
  let promptAssets = $state<AiPromptAsset[]>([...BUILTIN_SKILLS]);
  /** False while the project's chats are loading; nothing may send or persist then. */
  let sessionsReady = $state(false);
  let destroyed = false;
  /** No-project chats offered to the next project if it has none of its own. */
  let carryOver: TalkSession[] = [];
  let preferredActiveId: string | null = aiTalkSessions.activeId;
  const detachSessions = aiTalkSessions.attach();
  const SUPPORTED_CONTEXT_EXTENSIONS = new Set(['.md', '.txt', '.canvas', '.kanban']);

  function showStatus(msg: string, durationMs = 3000) {
    if (statusTimer) clearTimeout(statusTimer);
    if (undoTimer) {
      clearTimeout(undoTimer);
      undoTimer = null;
    }
    undoSnapshot = null;
    saveStatus = msg;
    statusTimer = setTimeout(() => {
      saveStatus = null;
      statusTimer = null;
    }, durationMs);
  }

  function offerUndo(label: string, restore: () => Promise<void>, durationMs = 8000) {
    if (statusTimer) {
      clearTimeout(statusTimer);
      statusTimer = null;
    }
    saveStatus = null;
    if (undoTimer) clearTimeout(undoTimer);
    undoSnapshot = { label, restore };
    undoTimer = setTimeout(() => {
      undoSnapshot = null;
      undoTimer = null;
    }, durationMs);
  }

  async function runUndo() {
    const current = undoSnapshot;
    if (!current) return;
    undoSnapshot = null;
    if (undoTimer) {
      clearTimeout(undoTimer);
      undoTimer = null;
    }
    await current.restore();
  }

  function openSettingsDrawer(focusSelector?: string) {
    settingsOpen = true;
    if (focusSelector) {
      queueMicrotask(() => document.querySelector<HTMLElement>(focusSelector)?.focus());
    }
  }

  // -------- Live editor selection (poll 300ms) --------
  // Shows a selection chip above the composer so the user knows their
  // current selection will be passed as context on the next send.
  // Dismissing the chip disables injection until the selection changes.

  let activeFileSnapshot = $state<EditorSnapshot | null>(null);
  let liveSnapshot = $state<EditorSnapshot | null>(null);
  let selectionState = $state<SelectionSuggestionState>({ snapshotKey: null, status: 'none' });
  let selectionTimer: ReturnType<typeof setInterval> | null = null;

  function refreshLiveSnapshot() {
    const s = getEditorSnapshot();
    activeFileSnapshot = s;
    // Only track non-empty selections.
    liveSnapshot = s && s.text.length > 0 ? s : null;
    selectionState = reduceSelectionSuggestion(selectionState, {
      type: 'selection-changed',
      key: liveSnapshot ? selectionKey(liveSnapshot) : null,
    });
  }

  function startSelectionPolling() {
    if (selectionTimer) return;
    refreshLiveSnapshot();
    selectionTimer = setInterval(refreshLiveSnapshot, 300);
  }

  function stopSelectionPolling() {
    if (selectionTimer) clearInterval(selectionTimer);
    selectionTimer = null;
  }

  // Consume "Ask AI Talk" requests dispatched from the Editor context menu or Command Palette.
  $effect(() => {
    const pending = pendingAiTalkAction.pendingSelection;
    if (!pending) return;
    const consumed = pendingAiTalkAction.consumeSelection();
    if (!consumed) return;
    addAttachments([selectionAttachment(consumed.snapshot)]);
    selectionState = reduceSelectionSuggestion(selectionState, {
      type: 'selection-changed',
      key: selectionKey(consumed.snapshot),
    });
    selectionState = reduceSelectionSuggestion(selectionState, { type: 'attach' });
    if (consumed.prompt && !chatInput.trim()) {
      chatInput = consumed.prompt;
    }
    settingsOpen = false;
    queueMicrotask(() => document.querySelector<HTMLTextAreaElement>('[data-testid="ai-talk-input"]')?.focus());
  });

  // ------------------------------- Chat -------------------------------

  let messages = $derived<DisplayMessage[]>(aiTalkSessions.active?.messages ?? []);
  let activeSessionId = $derived(aiTalkSessions.activeId);

  let chatInput = $state('');
  let composerCaret = $state<number | null>(null);
  let chatStreaming = $state(false);
  let chatStreamId: string | null = null;
  /**
   * Local stop for the chat/compact stream in flight. Aborting ends its event
   * loop at once, so a stopped turn keeps (and saves) what already arrived
   * even if the bridge never reports the cancellation back.
   */
  let streamAbort: AbortController | null = null;
  let chatScroller = $state<HTMLDivElement | undefined>(undefined);
  // Follow the stream only while the reader is already at the bottom; once
  // they scroll up to reread, stop yanking the view and offer a jump button.
  let stickToBottom = $state(true);
  // Live clock for the "Reasoning 3.2s" / "Thinking 1.4s" counters.
  let now = $state(Date.now());
  let turnStartedAt = $state<number | null>(null);
  let clockTimer: ReturnType<typeof setInterval> | null = null;
  let copiedIndex = $state<number | null>(null);
  /** User overrides of the reasoning disclosure, keyed by message index. */
  let reasoningOpen = $state<Record<number, boolean>>({});
  let inputBeforeCaret = $derived(
    composerCaret === null ? chatInput : chatInput.slice(0, Math.min(composerCaret, chatInput.length)),
  );
  // No trailing trim: a trailing space (inserted after picking a command)
  // must close the menu so Enter/Tab go back to normal typing.
  let commandMenuVisible = $derived(/^\s*\/[a-z-]*$/i.test(inputBeforeCaret));
  let commandQuery = $derived(commandMenuVisible ? inputBeforeCaret.trimStart().slice(1) : '');
  let mentionMenuVisible = $derived(/(^|\s)@[^\s]*$/.test(inputBeforeCaret));
  let mentionQuery = $derived((/(?:^|\s)@([^\s]*)$/.exec(inputBeforeCaret)?.[1] ?? '').toLowerCase());
  let mentionCandidates = $derived(buildMentionCandidates());
  let suggestedSelection = $derived(
    liveSnapshot && aiTalkSettings.value.includeSelection && selectionState.status !== 'none'
      ? { attachment: selectionAttachment(liveSnapshot), status: selectionState.status }
      : null,
  );
  let needsApiKey = $derived(
    aiTalkSettings.value.profiles.length === 0
    || (requiresApiKey(aiTalkSettings.value.baseUrl) && !aiTalkSettings.value.apiKey.trim()),
  );

  /**
   * Resolves the effective system prompt / model / temperature for the
   * active session, preferring the session's assigned preset over the
   * global AI Talk settings.
   */
  function activeConfig(): {
    systemPrompt: string;
    model: string;
    temperature: number;
  } {
    const s = aiTalkSettings.value;
    const presetId = aiTalkSessions.active?.presetId;
    const preset = presetId ? promptPresets.get(presetId) : null;
    return {
      systemPrompt: preset?.systemPrompt ?? s.systemPrompt,
      model: preset?.model ?? s.model,
      temperature: preset?.temperature ?? s.temperature,
    };
  }

  function attachmentToTurnRecord(att: AiContextAttachment): TurnAttachmentRecord {
    return {
      id: att.id,
      kind: att.kind,
      label: att.label,
      path: att.path,
      content: att.content,
      truncated: att.truncated,
    };
  }

  function addAttachments(items: AiContextAttachment[]) {
    const seen = new Set(attachments.map((item) => item.id));
    attachments = [...attachments, ...items.filter((item) => !seen.has(item.id))];
  }

  function removeAttachment(id: string) {
    attachments = attachments.filter((item) => item.id !== id);
  }

  function clearAttachments() {
    attachments = [];
  }

  function focusComposerAt(pos: number) {
    queueMicrotask(() => {
      const el = document.querySelector<HTMLTextAreaElement>('[data-testid="ai-talk-input"]');
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  }

  function pickCommand(id: string) {
    const pos = composerCaret === null ? chatInput.length : Math.min(composerCaret, chatInput.length);
    const after = chatInput.slice(pos).trimStart();
    const head = `/${id} `;
    chatInput = `${head}${after}`;
    composerCaret = head.length;
    focusComposerAt(head.length);
  }

  async function pickMention(token: string, attachment?: AiContextAttachment) {
    const pos = composerCaret === null ? chatInput.length : Math.min(composerCaret, chatInput.length);
    const before = chatInput.slice(0, pos);
    const after = chatInput.slice(pos);
    if (attachment) {
      addAttachments([await hydrateAttachment(attachment)]);
      const nextBefore = before.replace(/(^|\s)@[^\s]*$/, '$1');
      chatInput = `${nextBefore}${after}`.replace(/^\s+/, '');
      const nextCaret = Math.min(nextBefore.length, chatInput.length);
      composerCaret = nextCaret;
      focusComposerAt(nextCaret);
      return;
    }
    // Prefix tokens (`@file:`, `@folder:`) need a path typed contiguously after
    // the colon, so no trailing space — a space would break `file:[^\s]+`
    // matching and the mention would be dropped from the turn. Complete tokens
    // (`@selection`, …) get a trailing space to close the menu.
    const trailing = token.endsWith(':') ? '' : ' ';
    const nextBefore = before.replace(/(^|\s)@[^\s]*$/, `$1${token}${trailing}`);
    chatInput = `${nextBefore}${after}`;
    composerCaret = nextBefore.length;
    focusComposerAt(nextBefore.length);
  }

  function selectionKey(snapshot: EditorSnapshot): string {
    return `${snapshot.filePath ?? 'untitled'}:${snapshot.from}:${snapshot.to}:${snapshot.text.length}`;
  }

  function selectionAttachment(snapshot: EditorSnapshot): AiContextAttachment {
    return createAttachmentFromContext({
      id: `selection:${selectionKey(snapshot)}`,
      kind: 'selection',
      label: t('aiTalk.selectionChip', { count: snapshot.text.length }),
      path: snapshot.filePath ?? undefined,
      content: snapshot.text,
    });
  }

  function attachSelectionSuggestion() {
    if (!liveSnapshot) return;
    addAttachments([selectionAttachment(liveSnapshot)]);
    selectionState = reduceSelectionSuggestion(selectionState, { type: 'attach' });
  }

  function dismissSelectionSuggestion() {
    selectionState = reduceSelectionSuggestion(selectionState, { type: 'dismiss' });
  }

  function extension(path: string): string {
    const idx = path.lastIndexOf('.');
    return idx >= 0 ? path.slice(idx).toLowerCase() : '';
  }

  function flattenNodes(nodes: FileNode[]): FileNode[] {
    return nodes.flatMap((node) => [node, ...flattenNodes(node.children ?? [])]);
  }

  function buildMentionCandidates(): AiContextAttachment[] {
    const allNodes = flattenNodes(projectStore.files);
    const fileCandidates: AiContextAttachment[] = allNodes
      .filter((node) => !node.is_dir && SUPPORTED_CONTEXT_EXTENSIONS.has(extension(node.path)))
      .map((node) => ({
        id: `file:${node.path}`,
        kind: 'project-file',
        label: node.name,
        path: node.path,
        source: 'project',
        mode: 'full',
        content: '',
        estimatedChars: node.size ?? 0,
        truncated: false,
      }));
    const folderCandidates: AiContextAttachment[] = allNodes
      .filter((node) => node.is_dir && !node.name.startsWith('.'))
      .map((node) => ({
        id: `folder:${node.path}`,
        kind: 'folder-summary',
        label: `${node.name}/`,
        path: node.path,
        source: 'project',
        mode: 'outline',
        content: '',
        estimatedChars: 0,
        truncated: false,
      }));
    const assetCandidates = promptAssets.map((asset) =>
      createAttachmentFromContext({
        id: `${asset.kind}:${asset.id}`,
        kind: 'manual-note',
        label: `Skill: ${asset.name}`,
        path: asset.path,
        content: asset.content,
      }),
    );
    const sessionCandidates: AiContextAttachment[] = aiTalkSessions.sessions
      .filter((session) => session.messages.length > 0)
      .map((session) => ({
        id: `session:${session.id}`,
        kind: 'session',
        label: `Session: ${session.title}`,
        source: 'session',
        mode: 'summary',
        content: session.messages.map((message) => `${message.role.toUpperCase()}: ${message.content}`).join('\n\n'),
        estimatedChars: session.title.length,
        truncated: false,
      }));
    return [...fileCandidates, ...folderCandidates, ...assetCandidates, ...sessionCandidates];
  }

  async function hydrateAttachment(attachment: AiContextAttachment): Promise<AiContextAttachment> {
    if (attachment.kind === 'folder-summary' && !attachment.content && attachment.path) {
      const item = await resolveFolderSummaryContext(attachment.path);
      return item ? createAttachmentFromContext(item) : attachment;
    }
    if (attachment.kind !== 'project-file' || attachment.content || !attachment.path) return attachment;
    const result = await commands.readFile(attachment.path);
    if (result.status === 'error') return attachment;
    return {
      ...attachment,
      content: result.data,
      estimatedChars: result.data.length,
    };
  }

  async function handleDropPaths(paths: string[]) {
    const allNodes = flattenNodes(projectStore.files);
    const toAdd: AiContextAttachment[] = [];
    for (const rawPath of paths) {
      const node = allNodes.find((n) => n.path === rawPath);
      if (node && !node.is_dir && SUPPORTED_CONTEXT_EXTENSIONS.has(extension(node.path))) {
        const res = await commands.readFile(node.path);
        if (res.status === 'ok') {
          toAdd.push(createAttachmentFromContext({
            id: `file:${node.path}`,
            kind: 'project-file',
            label: `File: ${node.name}`,
            path: node.path,
            content: res.data,
          }));
        }
      } else if (node && node.is_dir) {
        const item = await resolveFolderSummaryContext(node.path);
        if (item) toAdd.push(createAttachmentFromContext(item));
      }
    }
    if (toAdd.length > 0) addAttachments(toAdd);
  }

  async function handleSpecialTalkCommand(commandId: string): Promise<boolean> {
    if (commandId === 'clear') {
      clearChat();
      return true;
    }
    if (commandId === 'save') {
      await saveChatToProject();
      return true;
    }
    if (commandId === 'compact') {
      await compactConversation();
      return true;
    }
    return false;
  }

  function compactFailureMessage(result: Exclude<CompactionResult, { ok: true }>): string {
    if (result.reason === 'error') {
      const reason = formatAiError(result.message, result.status);
      return t('aiTalk.compactFailed', { reason });
    }
    return t('aiTalk.compactFailed', {
      reason: t(result.reason === 'empty' ? 'aiTalk.compactEmpty' : 'aiTalk.compactIncomplete'),
    });
  }

  async function compactConversation() {
    if (!sessionsReady || chatStreaming) return;
    // Compact the session that was active when the user asked, even if they
    // switch sessions before the reply arrives.
    const sessionId = aiTalkSessions.ensureOne();
    const history = aiTalkSessions.sessions.find((s) => s.id === sessionId)?.messages ?? [];
    if (history.length < 2) {
      showStatus(t('aiTalk.compactNeedsLonger'), 2500);
      return;
    }
    if (needsApiKey) {
      showStatus(t('aiTalk.compactNeedsKey'), 2500);
      openSettingsDrawer('[data-testid="ai-talk-api-key"]');
      return;
    }
    chatStreaming = true;
    const abort = new AbortController();
    streamAbort = abort;
    let failure: string | null = null;
    try {
      const cfg = activeConfig();
      const transcript = history
        .filter((m) => m.content.trim().length > 0)
        .map((m) => `${m.role.toUpperCase()}: ${m.content}`)
        .join('\n\n');
      const req = buildChatRequest({
        baseUrl: aiTalkSettings.value.baseUrl,
        apiKey: aiTalkSettings.value.apiKey,
        model: cfg.model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              'Compact this conversation into a concise memory summary for future writing context. Preserve names, decisions, unresolved questions, and user preferences.',
          },
          { role: 'user', content: transcript },
        ],
      });
      const streamId = await startTurnStream(req, abort);
      const result = streamId ? await collectCompactionSummary(aiStream(streamId, abort.signal)) : null;
      // An error (401/429, Stop, panel closed) or empty reply keeps the history.
      if (result?.ok) aiTalkSessions.compact(sessionId, result.summary);
      else if (result && !abort.signal.aborted) failure = compactFailureMessage(result);
      else failure = t('aiTalk.compactFailed', { reason: t('aiTalk.cancelled') });
    } catch (e) {
      failure = t('aiTalk.compactFailed', { reason: formatAiError(e instanceof Error ? e.message : String(e)) });
    } finally {
      streamAbort = null;
      chatStreaming = false;
      chatStreamId = null;
    }
    if (failure !== null) {
      const current = aiTalkSessions.sessions.find((s) => s.id === sessionId)?.messages;
      if (current) aiTalkSessions.updateMessages(sessionId, [...current, { role: 'assistant', content: '', error: failure }]);
    }
    await persistProjectSessions();
  }

  async function sendChat() {
    const text = chatInput.trim();
    if (!text || chatStreaming || !sessionsReady) return;
    // Make sure we have a session to write into.
    const sessionId = aiTalkSessions.ensureOne();
    const slash = parseSlashCommand(text);
    if (slash && await handleSpecialTalkCommand(slash.id)) {
      chatInput = '';
      composerCaret = null;
      return;
    }

    if (needsApiKey) {
      showStatus(t('aiTalk.missingApiKey'), 3500);
      openSettingsDrawer(
        aiTalkSettings.value.profiles.length === 0
          ? '[data-testid="ai-talk-profile-add"]'
          : '[data-testid="ai-talk-api-key"]',
      );
      return;
    }

    const mentionContexts = await resolveMentionContexts(text);
    const skillTokens = parseSkillTokens(text);
    const skillAttachments = skillAssetsForTokens(skillTokens, promptAssets).map((skill) =>
      createAttachmentFromContext({
        id: `skill:${skill.id}`,
        kind: 'manual-note',
        label: `Skill: ${skill.name}`,
        path: skill.path,
        content: skill.content,
      }),
    );
    const mentionAttachments = mentionContexts.map(createAttachmentFromContext);

    // Automatically attach the current editor selection when enabled and not dismissed.
    const autoSelection: AiContextAttachment[] = [];
    if (
      aiTalkSettings.value.includeSelection
      && liveSnapshot
      && selectionState.status !== 'dismissed'
    ) {
      const selAtt = selectionAttachment(liveSnapshot);
      const alreadyAttached = attachments.some((a) => a.kind === 'selection' && a.id === selAtt.id)
        || mentionAttachments.some((a) => a.kind === 'selection');
      if (!alreadyAttached) {
        autoSelection.push(selAtt);
      }
    }

    const turnContext = [...attachments, ...autoSelection, ...mentionAttachments, ...skillAttachments];
    const cleaned = stripSkillTokens(stripMentionTokens(slash ? slash.rest || text : text));
    const instruction = commandInstruction(slash);
    const effectiveText = instruction
      ? `${instruction}\n\nUser request: ${cleaned || slash?.rest || text}`
      : cleaned || text;

    const history: DisplayMessage[] = [
      ...messages,
      {
        role: 'user',
        content: effectiveText,
        attachments: turnContext.length > 0 ? turnContext.map(attachmentToTurnRecord) : undefined,
      },
    ];
    chatInput = '';
    composerCaret = null;
    attachments = [];
    await runAssistantTurn(sessionId, history, turnContext);
  }

  /** Start the bridge stream for a turn; null (and cancelled) if Stop came first. */
  async function startTurnStream(
    req: Parameters<typeof startAiStream>[0],
    abort: AbortController,
  ): Promise<string | null> {
    const id = await startAiStream(req);
    if (abort.signal.aborted) {
      void cancelAiStream(id).catch(() => {});
      return null;
    }
    chatStreamId = id;
    return id;
  }

  /**
   * Stream one assistant completion for the given conversation history
   * (which must end with a user message). Shared by send, retry, and edit.
   */
  async function runAssistantTurn(
    sessionId: string,
    history: DisplayMessage[],
    turnContext: AiContextAttachment[] = [],
  ) {
    // Snapshot messages through this turn locally so we can index into
    // the assistant slot as deltas arrive; we push the full array back
    // into the store after each update.
    const assistantIdx = history.length;
    const working: DisplayMessage[] = [...history, { role: 'assistant', content: '' }];
    aiTalkSessions.updateMessages(sessionId, working);
    chatStreaming = true;
    turnStartedAt = Date.now();
    now = turnStartedAt;
    clockTimer ??= setInterval(() => (now = Date.now()), 100);
    delete reasoningOpen[assistantIdx];
    scrollChat(true);
    let reasoningStartedAt: number | null = null;
    let reasoningMs: number | undefined;
    let lastLocalPersistAt = Date.now();

    let buffered = '';
    let bufferedReasoning = '';
    let streamError: string | undefined;
    const abort = new AbortController();
    streamAbort = abort;
    try {
      const cfg = activeConfig();
      const snap = getEditorSnapshot();
      const activeDocument = snap
        ? { filePath: snap.filePath, fullDoc: snap.fullDoc, from: snap.from, to: snap.to }
        : null;
      const reqMessages = assembleChatMessages({
        systemPrompt: cfg.systemPrompt,
        projectMemory: projectMemory?.content ?? null,
        activeDocument,
        includeCurrentFile: aiTalkSettings.value.includeCurrentFile,
        history,
        turnContext,
      });
      const req = buildChatRequest({
        baseUrl: aiTalkSettings.value.baseUrl,
        apiKey: aiTalkSettings.value.apiKey,
        model: cfg.model,
        temperature: cfg.temperature,
        messages: reqMessages,
      });
      const streamId = await startTurnStream(req, abort);
      if (streamId) {
        for await (const ev of aiStream(streamId, abort.signal)) {
          if (ev.kind === 'chunk') {
            const delta = parseChatChunk(ev.data);
            if (delta?.error) {
              streamError = formatAiError(delta.error);
              working[assistantIdx] = {
                role: 'assistant',
                content: buffered,
                reasoning: bufferedReasoning || undefined,
                reasoningMs,
                error: streamError,
              };
              aiTalkSessions.updateMessages(sessionId, [...working], { persist: false });
              break;
            }
            if (delta?.reasoning) {
              reasoningStartedAt ??= Date.now();
              bufferedReasoning += delta.reasoning;
            }
            if (delta?.content) {
              if (reasoningStartedAt !== null && reasoningMs === undefined) reasoningMs = Date.now() - reasoningStartedAt;
              buffered += delta.content;
            }
            if (delta?.reasoning || delta?.content) {
              working[assistantIdx] = {
                role: 'assistant',
                content: buffered,
                reasoning: bufferedReasoning || undefined,
                reasoningMs,
              };
              const ts = Date.now();
              const shouldPersist = ts - lastLocalPersistAt >= 1000;
              if (shouldPersist) lastLocalPersistAt = ts;
              aiTalkSessions.updateMessages(sessionId, [...working], { persist: shouldPersist });
              scrollChat();
            }
          } else if (ev.kind === 'error') {
            streamError = formatAiError(ev.message, ev.status);
            working[assistantIdx] = {
              role: 'assistant',
              content: buffered,
              reasoning: bufferedReasoning || undefined,
              reasoningMs,
              error: streamError,
            };
            aiTalkSessions.updateMessages(sessionId, [...working], { persist: false });
          }
        }
      }
      // Stopped (Stop button, session switch, app backgrounded): keep what arrived.
      if (abort.signal.aborted) {
        working[assistantIdx] = {
          role: 'assistant',
          content: buffered,
          reasoning: bufferedReasoning || undefined,
          reasoningMs,
          error: t('aiTalk.cancelled'),
        };
        aiTalkSessions.updateMessages(sessionId, [...working], { persist: false });
      }
    } catch (e) {
      working[assistantIdx] = {
        role: 'assistant',
        content: buffered,
        reasoning: bufferedReasoning || undefined,
        reasoningMs,
        error: formatAiError(e instanceof Error ? e.message : String(e)),
      };
      aiTalkSessions.updateMessages(sessionId, [...working], { persist: false });
    } finally {
      if (reasoningStartedAt !== null && reasoningMs === undefined) {
        working[assistantIdx] = { ...working[assistantIdx], reasoningMs: Date.now() - reasoningStartedAt };
        aiTalkSessions.updateMessages(sessionId, [...working], { persist: false });
      }
      aiTalkSessions.flushPersist();
      streamAbort = null;
      stopClock();
      chatStreaming = false;
      chatStreamId = null;
      await persistProjectSessions();
    }
  }

  function stopClock() {
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = null;
    turnStartedAt = null;
  }

  // -------- Per-message actions: copy / insert / edit / retry / suggestions --------

  let editingIndex = $state<number | null>(null);
  let editingText = $state('');

  function copyMessage(content: string, index?: number) {
    void navigator.clipboard?.writeText(content).then(
      () => {
        if (index === undefined) return;
        copiedIndex = index;
        setTimeout(() => {
          if (copiedIndex === index) copiedIndex = null;
        }, 1400);
      },
      () => {},
    );
  }

  function insertReplyIntoEditor(content: string) {
    const clean = cleanAssistantTextForCopy(content);
    if (!clean.trim()) return;
    if (insertIntoActiveEditor(clean)) {
      showStatus(t('aiTalk.inserted'), 2200);
    }
  }

  /** Regenerate the assistant message at index `i` from the turns before it. */
  function retryMessage(i: number) {
    if (chatStreaming || !activeSessionId) return;
    const history = messages.slice(0, i);
    if (history.length === 0 || history[history.length - 1].role !== 'user') return;
    const turnContext = [...attachments];
    attachments = [];
    void runAssistantTurn(activeSessionId, history, turnContext);
  }

  function startEditMessage(i: number) {
    if (chatStreaming) return;
    editingIndex = i;
    editingText = messages[i].content;
  }

  function cancelEditMessage() {
    editingIndex = null;
    editingText = '';
  }

  /** Replace the edited user message, drop everything after it, and re-send. */
  function submitEditMessage() {
    if (editingIndex == null || chatStreaming || !activeSessionId) return;
    const text = editingText.trim();
    if (!text) return;
    const origAttachments = messages[editingIndex]?.attachments;
    const turnContext = [...attachments];
    const history: DisplayMessage[] = [
      ...messages.slice(0, editingIndex),
      {
        role: 'user',
        content: text,
        attachments: turnContext.length > 0 ? turnContext.map(attachmentToTurnRecord) : origAttachments,
      },
    ];
    attachments = [];
    cancelEditMessage();
    void runAssistantTurn(activeSessionId, history, turnContext);
  }

  function onEditKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancelEditMessage();
      return;
    }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!e.shiftKey && !e.altKey && platform.isHardwareEnter(e)))) {
      e.preventDefault();
      submitEditMessage();
    }
  }

  function updateSuggestionStatuses(messageIndex: number, updates: Record<string, SuggestionStatus>) {
    if (!activeSessionId || Object.keys(updates).length === 0) return;
    const next = messages.map((m, idx) =>
      idx === messageIndex
        ? { ...m, suggestionStatus: { ...(m.suggestionStatus ?? {}), ...updates } }
        : m,
    );
    aiTalkSessions.updateMessages(activeSessionId, next);
    void persistProjectSessions();
  }

  function setSuggestionStatus(messageIndex: number, suggestionId: string, status: SuggestionStatus) {
    updateSuggestionStatuses(messageIndex, { [suggestionId]: status });
  }

  /** Apply a suggestion to the active editor document by exact match. */
  function acceptSuggestion(messageIndex: number, suggestion: EditSuggestion) {
    const snap = getEditorSnapshot();
    const range = snap ? locateSuggestion(snap.fullDoc, suggestion) : null;
    if (!range) {
      setSuggestionStatus(messageIndex, suggestion.id, 'conflict');
      return;
    }
    replaceEditorRange(range.from, range.to, suggestion.replace);
    setSuggestionStatus(messageIndex, suggestion.id, 'accepted');
  }

  function rejectSuggestion(messageIndex: number, suggestion: EditSuggestion) {
    setSuggestionStatus(messageIndex, suggestion.id, 'rejected');
  }

  function acceptAllSuggestions(messageIndex: number, list: EditSuggestion[]) {
    const snap = getEditorSnapshot();
    const existingStatuses = messages[messageIndex]?.suggestionStatus ?? {};
    const pending = list.filter((s) => !existingStatuses[s.id]);
    if (pending.length === 0) return;
    if (!snap) {
      const conflicts: Record<string, SuggestionStatus> = {};
      for (const s of pending) conflicts[s.id] = 'conflict';
      updateSuggestionStatuses(messageIndex, conflicts);
      return;
    }
    const located: Array<{ id: string; from: number; to: number; insert: string }> = [];
    const statuses: Record<string, SuggestionStatus> = {};
    for (const s of pending) {
      const range = locateSuggestion(snap.fullDoc, s);
      if (!range) {
        statuses[s.id] = 'conflict';
      } else {
        located.push({ id: s.id, from: range.from, to: range.to, insert: s.replace });
      }
    }
    located.sort((a, b) => a.from - b.from || a.to - b.to);
    const nonOverlapping: Array<{ id: string; from: number; to: number; insert: string }> = [];
    let cursor = -1;
    for (const edit of located) {
      if (edit.from < cursor) {
        statuses[edit.id] = 'conflict';
      } else {
        nonOverlapping.push(edit);
        cursor = edit.to;
      }
    }
    if (nonOverlapping.length > 0 && replaceEditorRanges(nonOverlapping)) {
      for (const edit of nonOverlapping) statuses[edit.id] = 'accepted';
    } else {
      for (const edit of nonOverlapping) statuses[edit.id] = 'conflict';
    }
    updateSuggestionStatuses(messageIndex, statuses);
  }

  /**
   * Stop the stream in flight. The owning turn ends locally — keeping and
   * saving any partial reply — and resets the streaming state itself.
   */
  async function cancelChat() {
    streamAbort?.abort();
    if (chatStreamId) {
      const id = chatStreamId;
      chatStreamId = null;
      await cancelAiStream(id).catch(() => {});
    }
  }

  function clearChat() {
    const session = aiTalkSessions.active;
    if (!session) return;
    const hadMessages = session.messages.length > 0;
    const snapshot = hadMessages
      ? {
          id: session.id,
          title: session.title,
          messages: JSON.parse(JSON.stringify(session.messages)) as DisplayMessage[],
        }
      : null;
    cancelEditMessage();
    reasoningOpen = {};
    aiTalkSessions.clearMessages(session.id);
    void persistProjectSessions();
    if (snapshot) {
      offerUndo(t('aiTalk.clearedToast'), async () => {
        aiTalkSessions.updateMessages(snapshot.id, snapshot.messages);
        aiTalkSessions.rename(snapshot.id, snapshot.title);
        await persistProjectSessions();
      });
    }
  }

  // -------- Save current session to project as markdown --------

  function messagesToMarkdown(title: string, msgs: DisplayMessage[]): string {
    const iso = new Date().toISOString();
    const lines: string[] = [];
    lines.push(`# ${title}`);
    lines.push('');
    lines.push(`_Exported from AI Talk · ${iso}_`);
    lines.push('');
    for (const m of msgs) {
      lines.push(m.role === 'user' ? '## You' : m.role === 'system' ? '## Memory' : '## Assistant');
      lines.push('');
      lines.push(m.content);
      lines.push('');
    }
    return lines.join('\n');
  }

  function safeFilename(raw: string): string {
    return raw.replace(/[\/\\:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || 'chat';
  }

  async function saveChatToProject() {
    const session = aiTalkSessions.active;
    if (!session) {
      showStatus(t('aiTalk.saveNoActive'), 2500);
      return;
    }
    if (messages.length === 0) {
      showStatus(t('aiTalk.saveEmpty'), 2500);
      return;
    }
    const projectDir = projectStore.dirPath;
    if (!projectDir) {
      showStatus(t('aiTalk.saveNoProject'), 3000);
      return;
    }
    const stamp = new Date().toISOString().replace(/:/g, '-').replace(/\..+$/, '');
    const filename = `${safeFilename(session.title)}-${stamp}.md`;
    const body = messagesToMarkdown(session.title, messages);
    try {
      const resolvedPath = await saveAiChat(projectDir, filename, body);
      showStatus(t('aiTalk.savedChat', { name: aiChatBasename(resolvedPath) }), 4000);
    } catch (e) {
      showStatus(t('aiTalk.saveFailed', { reason: e instanceof Error ? e.message : String(e) }), 4000);
    }
  }

  function buildMemoryUpdate(existing: string | null | undefined, sessionTitle: string, msgs: DisplayMessage[]): string {
    const isoDate = new Date().toISOString().slice(0, 10);
    const summaries = msgs.filter((m) => m.role === 'system' && m.content.trim());
    const body = summaries.length > 0
      ? summaries.map((m) => m.content.trim()).join('\n\n')
      : msgs
          .filter((m) => m.content.trim())
          .map((m) => `### ${m.role === 'user' ? 'Prompt' : 'Note'}\n\n${m.content.trim()}`)
          .join('\n\n')
          .slice(0, 4000);
    const heading = sessionTitle === 'New chat' ? t('aiTalk.newChat') : sessionTitle;
    const entry = `## ${heading} (${isoDate})\n\n${body}`;
    if (existing?.trim()) {
      return existing.includes(body) ? existing : `${existing.trim()}\n\n---\n\n${entry}`;
    }
    return `# Project Memory\n\n${entry}`;
  }

  async function saveMemory() {
    const projectDir = projectStore.dirPath;
    if (!projectDir || messages.length === 0) return;
    const sessionTitle = aiTalkSessions.active?.title ?? 'Chat';
    const nextMemory = buildMemoryUpdate(projectMemory?.content, sessionTitle, messages);
    try {
      await writeAiMemory(projectDir, nextMemory);
      projectMemory = {
        id: 'memory.md',
        kind: 'memory',
        path: `${projectDir}/.novelist/ai/memory.md`,
        name: 'memory',
        content: nextMemory,
      };
      showStatus(t('aiTalk.savedMemory'), 3000);
    } catch (e) {
      showStatus(t('aiTalk.memoryFailed', { reason: e instanceof Error ? e.message : String(e) }), 3000);
    }
  }

  const projectLifecycle = new AiProjectLifecycle({
    async teardownProject(ctx) {
      await cancelChat();
      await persistSessionsFor(ctx.projectDir);
    },
    clearVolatileContext() {
      sessionsReady = false;
      chatInput = '';
      composerCaret = null;
      attachments = [];
      projectMemory = null;
      undoSnapshot = null;
      promptAssets = [...BUILTIN_SKILLS];
      cancelEditMessage();
      reasoningOpen = {};
      preferredActiveId = aiTalkSessions.activeId ?? preferredActiveId;
      carryOver = aiTalkSessions.releaseScope();
    },
    loadProject: loadProjectSessions,
  });

  // Chats belong to one project: reload them whenever the project changes,
  // even while the panel stays open (e.g. Cmd+1…9).
  $effect(() => {
    const projectDir = projectStore.dirPath;
    projectStore.generation;
    sessionsReady = false;
    void projectLifecycle
      .switchTo(projectDir, true)
      .catch((e) => console.warn('[ai-talk] project switch failed', e))
      .finally(() => {
        sessionsReady = !destroyed && projectLifecycle.status.kind === 'ready';
      });
  });

  async function readProjectSessions(ctx: AiProjectToken, projectDir: string): Promise<TalkSession[] | null> {
    const sessions: TalkSession[] = [];
    try {
      const assets = await listAiPromptAssets(projectDir);
      if (!projectLifecycle.isCurrent(ctx)) return null;
      promptAssets = [...BUILTIN_SKILLS, ...assets.skills];
      projectMemory = assets.memory ?? null;
      const files = await listAiSessions(projectDir, 'talk');
      for (const file of files) {
        const raw = await readAiSession(projectDir, 'talk', file.id);
        if (!projectLifecycle.isCurrent(ctx)) return null;
        if (!raw) continue;
        try {
          sessions.push(JSON.parse(raw) as TalkSession);
        } catch (e) {
          console.warn('[ai-talk] skipping unreadable chat', file.id, e);
        }
      }
    } catch (e) {
      console.warn('[ai-talk] failed to load project AI assets', e);
    }
    return projectLifecycle.isCurrent(ctx) ? sessions : null;
  }

  async function loadProjectSessions(ctx: AiProjectToken) {
    const projectDir = ctx.projectDir;
    const adoptable = carryOver;
    carryOver = [];
    if (!projectDir) {
      aiTalkSessions.enterScope(null, adoptable, preferredActiveId);
      return;
    }
    const loaded = await readProjectSessions(ctx, projectDir);
    if (loaded === null) return;
    const rememberedActiveId = aiTalkSessions.activeIdForProject(projectDir, preferredActiveId);
    // Older installations have only one device-wide active ID. On first
    // opening another project, keep its most recent chat rather than deleting
    // every old chat before an active one has even been chosen.
    const projectActiveId = loaded.some(session => session.id === rememberedActiveId)
      ? rememberedActiveId : loaded[0]?.id ?? null;
    // Close chats left unused past the auto-close window before they reach
    // the tab bar. The chat the user last had open is always kept.
    const { kept: sessions, closed } = partitionIdleSessions(
      loaded,
      aiTalkAutoClose.idleMs,
      Date.now(),
      new Set(projectActiveId ? [projectActiveId] : []),
    );
    void deleteSessionFiles(projectDir, closed.map((s) => s.id));
    // A project without saved chats starts fresh; only chats begun with no
    // project open are adopted — never another project's.
    const adopt = sessions.length === 0 && adoptable.length > 0;
    aiTalkSessions.enterScope(projectDir, adopt ? adoptable : sessions, adopt ? preferredActiveId : projectActiveId);
    if (adopt) await persistSessionsFor(projectDir);
  }

  async function persistSessionsFor(projectDir: string | null) {
    // Never write one project's chats into another (or mid-switch).
    if (!projectDir || !aiTalkSessions.ownsProject(projectDir)) return;
    await Promise.all(
      aiTalkSessions.sessions.map((session) =>
        writeAiSession(projectDir, 'talk', session.id, session).catch(() => {}),
      ),
    );
  }

  async function persistProjectSessions() {
    await persistSessionsFor(projectLifecycle.loadedProjectDir);
  }

  async function persistSession(id: string) {
    const projectDir = projectLifecycle.loadedProjectDir;
    if (!projectDir || !aiTalkSessions.ownsProject(projectDir)) return;
    const session = aiTalkSessions.sessions.find((s) => s.id === id);
    if (session) await writeAiSession(projectDir, 'talk', id, session).catch(() => {});
  }

  async function deleteSessionFiles(projectDir: string | null, ids: string[]) {
    if (!projectDir) return;
    await Promise.all(
      ids.map((id) =>
        deleteAiSession(projectDir, 'talk', id).catch((e) =>
          console.warn('[ai-talk] failed to delete chat', id, e),
        ),
      ),
    );
  }

  // -------- Auto-close --------
  // Chats unused for longer than the chosen window are closed (removed with
  // their files). Runs on load (above), whenever the window changes, and on
  // a slow timer while the panel is open. The chat on screen is never closed,
  // and nothing is closed mid-reply.
  const AUTO_CLOSE_SWEEP_MS = 5 * 60 * 1000;

  function sweepIdleSessions() {
    if (!sessionsReady || chatStreaming) return;
    const projectDir = projectLifecycle.loadedProjectDir;
    if (projectDir && !aiTalkSessions.ownsProject(projectDir)) return;
    const closed = aiTalkSessions.closeIdle(aiTalkAutoClose.idleMs);
    if (closed.length === 0) return;
    if (aiTalkSessions.sessions.length === 0) aiTalkSessions.create();
    void deleteSessionFiles(projectDir, closed);
  }

  $effect(() => {
    aiTalkAutoClose.value;
    if (!sessionsReady) return;
    // Only the window and readiness drive this effect, not every chat edit.
    untrack(sweepIdleSessions);
    const timer = setInterval(sweepIdleSessions, AUTO_CLOSE_SWEEP_MS);
    return () => clearInterval(timer);
  });

  function scrollChat(force = false) {
    if (force) stickToBottom = true;
    if (!stickToBottom) return;
    queueMicrotask(() => {
      if (chatScroller) chatScroller.scrollTop = chatScroller.scrollHeight;
    });
  }

  function onChatScroll() {
    if (!chatScroller) return;
    const gap = chatScroller.scrollHeight - chatScroller.scrollTop - chatScroller.clientHeight;
    stickToBottom = gap < 48;
  }

  function jumpToBottom() {
    stickToBottom = true;
    chatScroller?.scrollTo({ top: chatScroller.scrollHeight, behavior: 'smooth' });
  }

  function formatSeconds(ms: number): string {
    const s = ms / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  }

  function formatCount(n: number): string {
    return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
  }

  let contextTokens = $derived.by(() => {
    const cfg = activeConfig();
    return estimateTurnContextTokens({
      systemPrompt: cfg.systemPrompt,
      projectMemory: projectMemory?.content ?? null,
      activeDocument: activeFileSnapshot
        ? {
            filePath: activeFileSnapshot.filePath,
            fullDoc: activeFileSnapshot.fullDoc,
            from: activeFileSnapshot.from,
            to: activeFileSnapshot.to,
          }
        : null,
      includeCurrentFile: aiTalkSettings.value.includeCurrentFile,
      includeSelection: aiTalkSettings.value.includeSelection,
      selectionDismissed: selectionState.status === 'dismissed',
      messages,
      attachments,
    });
  });

  function isReasoningOpen(i: number, m: DisplayMessage): boolean {
    if (i in reasoningOpen) return reasoningOpen[i];
    // Auto-expand while the model is still thinking, collapse once it answers.
    return chatStreaming && i === messages.length - 1 && !m.content;
  }

  function toggleReasoning(i: number, m: DisplayMessage) {
    reasoningOpen = { ...reasoningOpen, [i]: !isReasoningOpen(i, m) };
  }

  const STARTERS = ['continue', 'polish', 'consistency', 'brainstorm'] as const;

  function useStarter(key: (typeof STARTERS)[number]) {
    chatInput = t(`aiTalk.starter.${key}`);
    queueMicrotask(() => document.querySelector<HTMLTextAreaElement>('[data-testid="ai-talk-input"]')?.focus());
  }

  // -------- Background safety --------
  // Selection polling pauses while the app is hidden. A mobile OS may suspend
  // a backgrounded WebView mid-reply, so a stream in flight is stopped like
  // the Stop button: the partial reply stays in the session and goes through
  // the normal save path. That save is best-effort — the OS can suspend the
  // app before it lands. Desktop keeps streaming while minimized or occluded.
  function onPageHidden() {
    stopSelectionPolling();
    if (platform.isMobile && chatStreaming) void cancelChat();
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'hidden') onPageHidden();
    else startSelectionPolling();
  }

  // Open settings on mount if a request flag is set (used by "Configure" entry)
  onMount(() => {
    if (sessionStorage.getItem('novelist:ai-talk:open-settings') === '1') {
      sessionStorage.removeItem('novelist:ai-talk:open-settings');
      settingsOpen = true;
    } else if (!platform.isMobile) {
      queueMicrotask(() => document.querySelector<HTMLTextAreaElement>('[data-testid="ai-talk-input"]')?.focus());
    }
    if (document.visibilityState !== 'hidden') startSelectionPolling();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHidden);
    window.addEventListener('novelist:ai-talk:save-chat', saveChatToProject);
  });

  // ---- Session + preset helpers wired to SessionTabs / preset picker ----

  function handleSessionSelect(id: string) {
    // Cancel any in-flight stream on the previous session before switching.
    if (chatStreaming) void cancelChat();
    cancelEditMessage();
    attachments = [];
    composerCaret = null;
    aiTalkSessions.setActive(id);
    aiTalkSessions.touch(id);
    void persistSession(id);
    reasoningOpen = {};
    scrollChat(true);
  }

  function handleSessionDelete(id: string) {
    if (aiTalkSessions.activeId === id && chatStreaming) void cancelChat();
    const target = aiTalkSessions.sessions.find((s) => s.id === id);
    const snapshot =
      target && target.messages.length > 0
        ? (JSON.parse(JSON.stringify(target)) as TalkSession)
        : null;
    const projectDir = projectLifecycle.loadedProjectDir;
    const owned = !!projectDir && aiTalkSessions.ownsProject(projectDir);
    aiTalkSessions.delete(id);
    // Remove the file too, or the chat comes back the next time it loads.
    if (owned) void deleteSessionFiles(projectDir, [id]);
    // Always keep at least one session so the UI doesn't collapse to empty.
    if (aiTalkSessions.sessions.length === 0) aiTalkSessions.create();
    void persistProjectSessions();
    if (snapshot) {
      const title = snapshot.title === 'New chat' ? t('aiTalk.newChat') : snapshot.title;
      offerUndo(t('aiTalk.closedToast', { title }), async () => {
        aiTalkSessions.restoreSession(snapshot);
        await persistProjectSessions();
      });
    }
  }

  function handleSessionNew() {
    if (chatStreaming) void cancelChat();
    cancelEditMessage();
    attachments = [];
    chatInput = '';
    composerCaret = null;
    reasoningOpen = {};
    aiTalkSessions.create();
    void persistProjectSessions();
  }

  function handleSessionRename(id: string, title: string) {
    aiTalkSessions.rename(id, title);
    void persistProjectSessions();
  }

  function handlePresetChange(presetId: string) {
    if (!activeSessionId) return;
    aiTalkSessions.setPreset(activeSessionId, presetId === 'none' ? undefined : presetId);
    void persistProjectSessions();
  }

  let activePresetId = $derived(aiTalkSessions.active?.presetId ?? 'none');
  let activePresetLabel = $derived.by(() => {
    const preset = activePresetId === 'none' ? null : promptPresets.get(activePresetId);
    if (!preset) return t('aiTalk.noPreset');
    return `${typeof preset.icon === 'string' && preset.icon ? `${preset.icon} ` : ''}${preset.name}`;
  });
  let activeModelLabel = $derived.by(() => {
    const s = aiTalkSettings.value;
    const cfg = activeConfig();
    const profile = s.profiles.find((p) => p.id === s.activeProfileId);
    return cfg.model || profile?.label || s.model;
  });

  // Cancel any in-flight streams when the panel unmounts so the Rust task
  // exits and the Tauri listener gets cleaned up via the iterator's finally.
  onDestroy(() => {
    destroyed = true;
    sessionsReady = false;
    detachSessions();
    streamAbort?.abort();
    cancelPendingStreams([chatStreamId], cancelAiStream);
    stopSelectionPolling();
    stopClock();
    if (statusTimer) clearTimeout(statusTimer);
    if (undoTimer) clearTimeout(undoTimer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', onPageHidden);
    window.removeEventListener('novelist:ai-talk:save-chat', saveChatToProject);
  });
</script>


<main>
  <SessionTabs
    items={aiTalkSessions.sessions}
    activeId={aiTalkSessions.activeId}
    onSelect={handleSessionSelect}
    onNew={handleSessionNew}
    onDelete={handleSessionDelete}
    onRename={handleSessionRename}
    testidPrefix="ai-talk-session"
    newLabel={t('aiTalk.newChat')}
    deleteLabel={t('aiTalk.deleteSession')}
    renameLabel={t('aiTalk.renameSession')}
  />

  <header class="toolbar">
    <div class="usage" title="{t('aiTalk.context')} ≈ {contextTokens} tokens">
      <span class="usage-metric num" title={t('aiTalk.messageCount', { count: messages.length })}><History size={12} />{messages.length}</span>
      <span class="usage-metric num">≈{formatCount(contextTokens)} tokens</span>
    </div>
    <div class="tools">
      <button
        class="tool"
        onclick={compactConversation}
        disabled={chatStreaming || messages.length < 2}
        title={t('aiTalk.compact')}
        aria-label={t('aiTalk.compact')}
      ><ListChevronsDownUp size={15} /></button>
      <button
        class="tool"
        onclick={saveMemory}
        disabled={chatStreaming || messages.length === 0 || !projectStore.dirPath}
        title={t('aiTalk.memory')}
        aria-label={t('aiTalk.memory')}
      ><Bookmark size={15} /></button>
      <button
        class="tool"
        data-testid="ai-talk-save"
        onclick={saveChatToProject}
        disabled={chatStreaming || messages.length === 0}
        title={t('aiTalk.save')}
        aria-label={t('aiTalk.save')}
      ><Save size={15} /></button>
      <button
        class="tool"
        data-testid="ai-talk-clear"
        onclick={clearChat}
        disabled={chatStreaming}
        title={t('aiTalk.clear')}
        aria-label={t('aiTalk.clear')}
      ><Trash2 size={15} /></button>
      <button
        class="tool"
        class:active={settingsOpen}
        data-testid="ai-talk-settings-toggle"
        title={t('aiTalk.settings')}
        aria-label={t('aiTalk.settings')}
        aria-pressed={settingsOpen}
        onclick={() => (settingsOpen = !settingsOpen)}
      ><Settings2 size={15} /></button>
    </div>
  </header>

  {#if settingsOpen}
    <section class="settings-drawer">
      <AiTalkSettings compact />
    </section>
  {/if}

  <div class="chat-wrap">
    <div class="chat" data-testid="ai-talk-chat" bind:this={chatScroller} onscroll={onChatScroll}>
      {#each messages as m, i (i)}
        <div class="msg {m.role}" data-testid="ai-talk-msg-{m.role}">
          {#if editingIndex === i}
            <div class="edit-box" data-testid="ai-talk-edit-box">
              <!-- svelte-ignore a11y_autofocus -->
              <textarea rows="3" bind:value={editingText} onkeydown={onEditKeydown} data-testid="ai-talk-edit-input" autofocus></textarea>
              <div class="edit-actions">
                <button class="novelist-btn novelist-btn-quiet" onclick={cancelEditMessage}>{t('aiTalk.cancel')}</button>
                <button
                  class="novelist-btn novelist-btn-primary"
                  data-testid="ai-talk-edit-send"
                  disabled={!editingText.trim() || chatStreaming}
                  onclick={submitEditMessage}
                >{t('aiTalk.send')}</button>
              </div>
            </div>
          {:else if m.role === 'assistant'}
            {@const live = chatStreaming && i === messages.length - 1}
            {@const split = splitEditSuggestionsForDisplay(m.content, live)}
            {#if m.reasoning}
              {@const open = isReasoningOpen(i, m)}
              {@const thinking = live && !m.content}
              <div class="step" data-testid="ai-talk-reasoning" class:open>
                <button class="step-head" onclick={() => toggleReasoning(i, m)} aria-expanded={open}>
                  <Brain size={14} class="step-icon" />
                  <span class="step-title" class:shimmer={thinking} data-text={t('aiTalk.reasoning')}>{t('aiTalk.reasoning')}</span>
                  <span class="step-meta num">
                    {#if thinking && turnStartedAt}
                      {formatSeconds(now - turnStartedAt)}
                    {:else if m.reasoningMs !== undefined}
                      {formatSeconds(m.reasoningMs)}
                    {/if}
                  </span>
                  <ChevronRight size={13} class="step-chevron" />
                </button>
                {#if open}
                  <div class="step-body"><pre>{m.reasoning}</pre></div>
                {/if}
              </div>
            {:else if live && !m.content}
              <div class="step">
                <div class="step-head static">
                  <Sparkles size={14} class="step-icon" />
                  <span class="step-title shimmer" data-text={t('aiTalk.thinking')}>{t('aiTalk.thinking')}</span>
                  {#if turnStartedAt}<span class="step-meta num">{formatSeconds(now - turnStartedAt)}</span>{/if}
                </div>
              </div>
            {/if}
            {@const body = split.suggestions.length > 0 || split.pendingSuggestion ? split.body : m.content}
            {#if body.trim()}
              <div class="content md" class:streaming={live && !split.pendingSuggestion}>{@html renderChatMarkdown(body)}</div>
            {/if}
            {#if split.pendingSuggestion}
              <div class="step">
                <div class="step-head static">
                  <Sparkles size={14} class="step-icon" />
                  <span class="step-title shimmer" data-text={t('aiTalk.draftingEdit')}>{t('aiTalk.draftingEdit')}</span>
                </div>
              </div>
            {/if}
            {#if split.suggestions.length > 0}
              <div class="suggestions">
                {#each split.suggestions as s (s.id)}
                  <AiEditSuggestionCard
                    suggestion={s}
                    status={m.suggestionStatus?.[s.id]}
                    disabled={chatStreaming}
                    onAccept={() => acceptSuggestion(i, s)}
                    onReject={() => rejectSuggestion(i, s)}
                  />
                {/each}
                {#if split.suggestions.length > 1 && split.suggestions.some((s) => !m.suggestionStatus?.[s.id])}
                  <div class="suggestions-bulk">
                    <button
                      class="novelist-btn novelist-btn-ghost novelist-btn-sm"
                      data-testid="ai-talk-accept-all-suggestions"
                      disabled={chatStreaming}
                      onclick={() => acceptAllSuggestions(i, split.suggestions)}
                    ><Check size={12} />{t('aiTalk.acceptAll')}</button>
                  </div>
                {/if}
              </div>
            {/if}
            {#if m.error}
              {@const configRelated = /401|403|404|api key|unauthorized|invalid_api_key|model|endpoint/i.test(m.error)}
              <div class="msg-error" role="alert" data-testid="ai-talk-msg-error">
                <TriangleAlert size={14} class="err-icon" />
                <span class="err-text">{m.error}</span>
                <div class="err-actions">
                  {#if i > 0 && messages[i - 1].role === 'user'}
                    <button
                      type="button"
                      class="novelist-btn novelist-btn-ghost novelist-btn-sm"
                      disabled={chatStreaming}
                      onclick={() => retryMessage(i)}
                    >{t('aiTalk.retry')}</button>
                  {/if}
                  {#if configRelated}
                    <button
                      type="button"
                      class="novelist-btn novelist-btn-ghost novelist-btn-sm"
                      onclick={() => openSettingsDrawer('[data-testid="ai-talk-api-key"]')}
                    >{t('aiTalk.openSettings')}</button>
                  {/if}
                </div>
              </div>
            {/if}
            {#if !live}
              {@const cleanCopy = cleanAssistantTextForCopy(m.content)}
              <div class="msg-actions">
                {#if cleanCopy.trim()}
                  <button
                    onclick={() => copyMessage(cleanCopy, i)}
                    title={t('aiTalk.copy')}
                    aria-label={t('aiTalk.copy')}
                    class:copied={copiedIndex === i}
                  >{#if copiedIndex === i}<Check size={13} />{:else}<Copy size={13} />{/if}</button>
                {/if}
                {#if tabsStore.activeTab && cleanCopy.trim()}
                  <button
                    data-testid="ai-talk-insert"
                    disabled={chatStreaming}
                    onclick={() => insertReplyIntoEditor(m.content)}
                    title={t('aiTalk.insertToEditor')}
                    aria-label={t('aiTalk.insertToEditor')}
                  ><CornerDownLeft size={13} /></button>
                {/if}
                {#if i > 0 && messages[i - 1].role === 'user'}
                  <button
                    data-testid="ai-talk-retry"
                    disabled={chatStreaming}
                    onclick={() => retryMessage(i)}
                    title={t('aiTalk.retry')}
                    aria-label={t('aiTalk.retry')}
                  ><RotateCcw size={13} /></button>
                {/if}
              </div>
            {/if}
          {:else if m.role === 'system'}
            <details class="memory-card">
              <summary><Bookmark size={13} />{t('aiTalk.memorySummary')}</summary>
              <div class="content md">{@html renderChatMarkdown(m.content)}</div>
            </details>
          {:else}
            {#if m.attachments && m.attachments.length > 0}
              <div class="msg-attachments">
                {#each m.attachments as att (att.id)}
                  <span class="msg-att-pill" title={att.path ?? att.label}>
                    <FileText size={10} />
                    <span>{att.label}</span>
                  </span>
                {/each}
              </div>
            {/if}
            <div class="content user-card">{m.content}</div>
            <div class="msg-actions user-actions">
              <button
                onclick={() => copyMessage(m.content, i)}
                title={t('aiTalk.copy')}
                aria-label={t('aiTalk.copy')}
                class:copied={copiedIndex === i}
              >{#if copiedIndex === i}<Check size={13} />{:else}<Copy size={13} />{/if}</button>
              <button
                data-testid="ai-talk-edit"
                disabled={chatStreaming}
                onclick={() => startEditMessage(i)}
                title={t('aiTalk.edit')}
                aria-label={t('aiTalk.edit')}
              ><Pencil size={13} /></button>
            </div>
          {/if}
        </div>
      {/each}
      {#if messages.length === 0}
        <div class="empty">
          {#if needsApiKey}
            <div class="onboarding-card" data-testid="ai-talk-onboarding">
              <div class="empty-mark"><Plug size={20} /></div>
              <p class="empty-title">{t('aiTalk.setupTitle')}</p>
              <p class="empty-body">{t('aiTalk.setupBody')}</p>
              <button
                type="button"
                class="novelist-btn novelist-btn-primary"
                data-testid="ai-talk-open-settings-cta"
                onclick={() =>
                  openSettingsDrawer(
                    aiTalkSettings.value.profiles.length === 0
                      ? '[data-testid="ai-talk-profile-add"]'
                      : '[data-testid="ai-talk-api-key"]',
                  )}
              >{t('aiTalk.setupAction')}</button>
            </div>
          {:else}
            <div class="empty-mark"><Feather size={20} /></div>
            <p class="empty-title">{t('aiTalk.emptyTitle')}</p>
            <p class="empty-body">{t('aiTalk.emptyBody')}</p>
            <div class="starters">
              {#each STARTERS as key}
                <button class="starter" onclick={() => useStarter(key)}>{t(`aiTalk.starter.${key}`)}</button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
    <button
      class="scroll-bottom"
      data-visible={!stickToBottom && messages.length > 0}
      onclick={jumpToBottom}
      title={t('aiTalk.scrollToBottom')}
      aria-label={t('aiTalk.scrollToBottom')}
      tabindex={stickToBottom ? -1 : 0}
    ><ArrowDown size={15} /></button>
  </div>

  {#if needsApiKey && messages.length > 0 && !settingsOpen}
    <div class="save-status undo-status" data-testid="ai-talk-onboarding">
      <span class="status-text">{t('aiTalk.missingApiKey')}</span>
      <button
        type="button"
        class="undo-btn"
        data-testid="ai-talk-open-settings-cta"
        onclick={() =>
          openSettingsDrawer(
            aiTalkSettings.value.profiles.length === 0
              ? '[data-testid="ai-talk-profile-add"]'
              : '[data-testid="ai-talk-api-key"]',
          )}
      >{t('aiTalk.setupAction')}</button>
    </div>
  {:else if undoSnapshot}
    <div class="save-status undo-status" data-testid="ai-talk-save-status">
      <span class="status-text">{undoSnapshot.label}</span>
      <button type="button" class="undo-btn" data-testid="ai-talk-undo" onclick={runUndo}>
        <Undo2 size={12} />
        <span>{t('aiTalk.undo')}</span>
      </button>
    </div>
  {:else if saveStatus}
    <div class="save-status" data-testid="ai-talk-save-status">{saveStatus}</div>
  {/if}

  <div data-testid="ai-talk-composer">
    <AiComposer
      value={chatInput}
      placeholder={t('aiTalk.placeholder')}
      hint={t('aiTalk.hint')}
      inputTestId="ai-talk-input"
      attachments={attachments}
      mentionVisible={mentionMenuVisible}
      mentionQuery={mentionQuery}
      mentionCandidates={mentionCandidates}
      commandVisible={commandMenuVisible}
      commandQuery={commandQuery}
      suggestedSelection={suggestedSelection}
      busy={chatStreaming}
      canSend={Boolean(chatInput.trim())}
      sendLabel={t('aiTalk.send')}
      sendTestId="ai-talk-send"
      stopTestId="ai-talk-stop"
      onInput={(value) => (chatInput = value)}
      onCaretChange={(pos) => (composerCaret = pos)}
      onSend={sendChat}
      onStop={cancelChat}
      onPickMention={pickMention}
      onPickCommand={pickCommand}
      onRemoveAttachment={removeAttachment}
      onClearAttachments={clearAttachments}
      onAttachSelection={attachSelectionSuggestion}
      onDismissSelection={dismissSelectionSuggestion}
      onDropPaths={handleDropPaths}
    >
      {#snippet footer()}
        <label class="chip chip-strong" title={t('aiTalk.preset')}>
          <span class="chip-label">{activePresetLabel}</span>
          <select
            data-testid="ai-talk-preset-picker"
            value={activePresetId}
            onchange={(e) => handlePresetChange(e.currentTarget.value)}
            aria-label={t('aiTalk.preset')}
          >
            <option value="none">{t('aiTalk.noPreset')}</option>
            {#each promptPresets.all as p (p.id)}
              <option value={p.id}>{typeof p.icon === 'string' && p.icon ? `${p.icon} ` : ''}{p.name}</option>
            {/each}
          </select>
          <ChevronDown size={11} class="chip-caret" />
        </label>
        <label class="chip" title={t('aiTalk.modelProfile')}>
          <Sparkles size={12} class="chip-icon" />
          <span class="chip-label">{activeModelLabel}</span>
          <select
            data-testid="ai-talk-model-picker"
            value={aiTalkSettings.value.activeProfileId}
            onchange={(e) => aiTalkSettings.update({ activeProfileId: e.currentTarget.value })}
            aria-label={t('aiTalk.modelProfile')}
          >
            {#each aiTalkSettings.value.profiles as p (p.id)}
              <option value={p.id}>{p.model && p.model !== p.label ? `${p.label} · ${p.model}` : (p.label || p.model)}</option>
            {/each}
          </select>
          <ChevronDown size={11} class="chip-caret" />
        </label>
        {#if activeFileSnapshot}
          {@const fileLabel = activeFileSnapshot.filePath?.split(/[\\/]/).filter(Boolean).pop() ?? 'untitled'}
          <button
            type="button"
            class="chip chip-file"
            class:active={aiTalkSettings.value.includeCurrentFile}
            data-testid="ai-talk-current-file-toggle"
            aria-pressed={aiTalkSettings.value.includeCurrentFile}
            title={t('aiTalk.currentFileToggleTitle')}
            onclick={() => aiTalkSettings.update({ includeCurrentFile: !aiTalkSettings.value.includeCurrentFile })}
          >
            <FileText size={11} class="chip-icon" />
            <span class="chip-label">{fileLabel}</span>
          </button>
        {/if}
      {/snippet}
    </AiComposer>
  </div>
</main>

<style>
  main {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    overflow: hidden;
    color: var(--novelist-text);
    background: var(--novelist-bg);
    font-size: 13px;
  }

  /* ---- Toolbar: context usage + icon actions (OpenFic-style) ---- */
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 30px;
    padding: 2px 6px 2px 12px;
    border-bottom: 1px solid var(--novelist-border-subtle, var(--novelist-border));
  }
  .usage {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    font-size: 11px;
    color: var(--novelist-text-secondary);
  }
  .usage-metric {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: var(--novelist-text-tertiary);
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  .tools {
    display: flex;
    align-items: center;
    gap: 1px;
    flex: 0 0 auto;
  }
  .tool {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    transition: background 80ms, color 80ms;
  }
  .tool:not(:disabled):hover,
  .tool.active {
    color: var(--novelist-text);
    background: var(--novelist-bg-secondary);
  }
  .tool:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .settings-drawer {
    padding: 10px 12px;
    background: var(--novelist-bg-secondary);
    border-bottom: 1px solid var(--novelist-border);
    max-height: 50%;
    overflow-y: auto;
  }

  /* ---- Transcript ---- */
  .chat-wrap {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .chat {
    flex: 1;
    overflow-y: auto;
    padding: 14px clamp(10px, 4%, 22px) 20px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .msg {
    display: flex;
    flex-direction: column;
    gap: 6px;
    animation: msg-in 0.28s ease-out;
  }
  @keyframes msg-in {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: none; }
  }
  .msg.user {
    align-items: flex-end;
  }
  .content {
    word-wrap: break-word;
    overflow-wrap: anywhere;
  }
  .user-card {
    max-width: 88%;
    padding: 8px 11px;
    border: 1px solid var(--novelist-border);
    border-radius: 10px;
    background: var(--novelist-bg-secondary);
    color: var(--novelist-text);
    white-space: pre-wrap;
    line-height: 1.5;
  }

  /* Assistant replies render as flowing prose — no bubble. */
  .md {
    font-family: var(--novelist-editor-font);
    font-size: 14px;
    line-height: 1.75;
    color: var(--novelist-text);
  }
  .md :global(p) { margin: 0 0 0.6em; }
  .md :global(p:last-child) { margin-bottom: 0; }
  .md :global(h1),
  .md :global(h2),
  .md :global(h3),
  .md :global(h4) {
    margin: 0.9em 0 0.4em;
    font-size: 1.02em;
    font-weight: 600;
    color: var(--novelist-heading-color, var(--novelist-text));
  }
  .md :global(h1) { font-size: 1.15em; }
  .md :global(:first-child) { margin-top: 0; }
  .md :global(ul),
  .md :global(ol) { margin: 0.2em 0 0.6em; padding-left: 1.4em; }
  .md :global(ul) { list-style: disc; }
  .md :global(ol) { list-style: decimal; }
  .md :global(li::marker) { color: var(--novelist-text-tertiary); }
  .md :global(li) { margin: 0.15em 0; }
  .md :global(blockquote) {
    margin: 0.4em 0 0.7em;
    padding: 2px 0 2px 12px;
    border-left: 2px solid var(--novelist-blockquote-border, var(--novelist-border));
    color: var(--novelist-text-secondary);
  }
  .md :global(code) {
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 0.86em;
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--novelist-code-bg, var(--novelist-bg-secondary));
  }
  .md :global(pre) {
    margin: 0.4em 0 0.8em;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--novelist-code-bg, var(--novelist-bg-secondary));
    overflow-x: auto;
    line-height: 1.5;
  }
  .md :global(pre code) { padding: 0; background: none; font-size: 12px; }
  .md :global(hr) { border: 0; border-top: 1px solid var(--novelist-border); margin: 0.8em 0; }
  .md :global(.md-link) { color: var(--novelist-link-color, var(--novelist-accent)); text-decoration: underline; text-underline-offset: 2px; }
  .md :global(table) {
    width: 100%;
    border-collapse: collapse;
    margin: 0.5em 0 0.8em;
    font-size: 12.5px;
    line-height: 1.45;
  }
  .md :global(th),
  .md :global(td) {
    border: 1px solid var(--novelist-border);
    padding: 5px 8px;
    text-align: left;
  }
  .md :global(th) {
    background: var(--novelist-bg-secondary);
    font-weight: 600;
  }
  .md.streaming > :global(:last-child)::after {
    content: '';
    display: inline-block;
    width: 6px;
    height: 1em;
    margin-left: 2px;
    vertical-align: -0.12em;
    border-radius: 1px;
    background: var(--novelist-accent);
    animation: caret-blink 1s steps(2, start) infinite;
  }
  @keyframes caret-blink { to { visibility: hidden; } }

  /* ---- Step rows (reasoning / thinking) ---- */
  .step {
    display: flex;
    flex-direction: column;
  }
  .step-head {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 24px;
    padding: 0;
    border: 0;
    background: transparent;
    font: inherit;
    font-size: 12px;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    text-align: left;
    align-self: flex-start;
  }
  .step-head.static { cursor: default; }
  .step-head :global(.step-icon) { color: var(--novelist-text-tertiary); flex: 0 0 auto; }
  .step-head :global(.step-chevron) {
    color: var(--novelist-text-tertiary);
    transition: transform 120ms ease;
  }
  .step.open .step-head :global(.step-chevron) { transform: rotate(90deg); }
  .step-head:not(.static):hover,
  .step-head:not(.static):hover :global(.step-icon),
  .step-head:not(.static):hover :global(.step-chevron) {
    color: var(--novelist-text);
  }
  .step-title { font-weight: 500; }
  .step-meta {
    color: var(--novelist-text-tertiary);
    font-family: ui-monospace, 'SF Mono', Menlo, monospace;
    font-size: 11px;
  }
  .step-body {
    position: relative;
    margin: 6px 0 2px 6px;
    padding-left: 14px;
  }
  .step-body::before {
    content: '';
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    width: 1px;
    background: color-mix(in srgb, var(--novelist-text) 18%, transparent);
  }
  .step-body pre {
    margin: 0;
    font-family: inherit;
    font-size: 12px;
    line-height: 1.7;
    color: var(--novelist-text-secondary);
    white-space: pre-wrap;
    word-wrap: break-word;
    max-height: 320px;
    overflow: auto;
  }
  /* Shimmering label while the model is working. */
  .shimmer {
    position: relative;
    color: var(--novelist-text-tertiary);
  }
  .shimmer::after {
    content: attr(data-text);
    position: absolute;
    inset: 0;
    color: transparent;
    background-image: linear-gradient(
      90deg,
      transparent 35%,
      var(--novelist-text) 50%,
      transparent 65%
    );
    background-size: 250% 100%;
    background-clip: text;
    -webkit-background-clip: text;
    animation: shimmer 2.4s ease-in-out infinite;
  }
  @keyframes shimmer {
    from { background-position: 100% 0; }
    to { background-position: -150% 0; }
  }

  .memory-card {
    border: 1px dashed var(--novelist-border);
    border-radius: 10px;
    padding: 6px 10px;
    background: var(--novelist-bg-secondary);
  }
  .memory-card summary {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    font-size: 12px;
    color: var(--novelist-text-secondary);
    user-select: none;
  }
  .memory-card[open] summary { margin-bottom: 6px; }

  /* ---- Hover toolbar under each message ---- */
  .msg-actions {
    display: flex;
    gap: 2px;
    min-height: 24px;
    opacity: 0;
    transition: opacity 120ms;
  }
  .msg:hover .msg-actions,
  .msg:focus-within .msg-actions {
    opacity: 1;
  }
  .msg-actions button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--novelist-text-tertiary);
    cursor: pointer;
  }
  .msg-actions button:hover:not(:disabled) {
    color: var(--novelist-text);
    background: var(--novelist-bg-secondary);
  }
  .msg-actions button.copied { color: #2da44e; }
  .msg-actions button:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .edit-box {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
  }
  .edit-box textarea {
    width: 100%;
    box-sizing: border-box;
    background: var(--novelist-bg);
    border: 1px solid color-mix(in srgb, var(--novelist-text) 40%, var(--novelist-border));
    color: var(--novelist-text);
    border-radius: 10px;
    padding: 8px 10px;
    font: inherit;
    line-height: 1.5;
    resize: vertical;
    outline: none;
  }
  .edit-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .suggestions {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .suggestions-bulk {
    display: flex;
    justify-content: flex-end;
  }
  .msg-attachments {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 4px;
    max-width: 88%;
  }
  .msg-att-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 180px;
    padding: 2px 7px;
    border: 1px solid var(--novelist-border);
    border-radius: 999px;
    background: var(--novelist-bg);
    color: var(--novelist-text-secondary);
    font-size: 11px;
  }
  .msg-att-pill span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .msg-error {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 10px;
    border: 1px solid color-mix(in srgb, var(--novelist-error, #c43c3c) 45%, var(--novelist-border));
    border-radius: 8px;
    background: color-mix(in srgb, var(--novelist-error, #c43c3c) 8%, var(--novelist-bg));
    color: var(--novelist-text);
    font-size: 12px;
    line-height: 1.45;
  }
  .msg-error :global(.err-icon) {
    flex: 0 0 auto;
    color: var(--novelist-error, #c43c3c);
  }
  .err-text {
    flex: 1 1 160px;
    min-width: 0;
    word-break: break-word;
  }
  .err-actions {
    display: inline-flex;
    gap: 4px;
    margin-left: auto;
  }
  .onboarding-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 16px;
    border: 1px dashed var(--novelist-border);
    border-radius: 12px;
    background: var(--novelist-bg-secondary);
    width: 100%;
    box-sizing: border-box;
  }
  .undo-status {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .status-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .undo-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
    padding: 2px 8px;
    border: 1px solid var(--novelist-border);
    border-radius: 6px;
    background: var(--novelist-bg);
    color: var(--novelist-accent);
    font: inherit;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
  }
  .undo-btn:hover {
    background: color-mix(in srgb, var(--novelist-accent) 10%, var(--novelist-bg));
  }
  .chip-file {
    border: 1px dashed transparent;
    background: transparent;
    font: inherit;
    opacity: 0.6;
  }
  .chip-file.active {
    opacity: 1;
    color: var(--novelist-accent);
    background: color-mix(in srgb, var(--novelist-accent) 10%, transparent);
    border-color: color-mix(in srgb, var(--novelist-accent) 30%, transparent);
  }

  /* ---- Empty state ---- */
  .empty {
    margin: auto;
    width: 90%;
    max-width: 300px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    padding: 24px 0;
  }
  .empty-mark {
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    margin-bottom: 12px;
    border-radius: 12px;
    color: var(--novelist-accent);
    background: var(--novelist-accent-soft, var(--novelist-bg-secondary));
  }
  .empty-title {
    margin: 0 0 4px;
    font-family: var(--novelist-editor-font);
    font-size: 15px;
    font-weight: 600;
    color: var(--novelist-text);
  }
  .empty-body {
    margin: 0 0 16px;
    font-size: 12px;
    line-height: 1.5;
    color: var(--novelist-text-secondary);
  }
  .starters {
    display: flex;
    flex-direction: column;
    gap: 6px;
    width: 100%;
  }
  .starter {
    padding: 8px 12px;
    border: 1px solid var(--novelist-border);
    border-radius: 8px;
    background: var(--novelist-bg);
    color: var(--novelist-text);
    font: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
    transition: border-color 120ms, background 120ms, box-shadow 120ms;
  }
  .starter:hover {
    border-color: color-mix(in srgb, var(--novelist-text) 22%, var(--novelist-border));
    background: var(--novelist-bg-secondary);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
  }

  /* ---- Floating scroll-to-bottom ---- */
  .scroll-bottom {
    position: absolute;
    right: 14px;
    bottom: 12px;
    z-index: 5;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: 1px solid var(--novelist-border);
    border-radius: 999px;
    background: var(--novelist-bg);
    color: var(--novelist-text);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
    cursor: pointer;
    opacity: 0;
    visibility: hidden;
    transform: translateY(6px);
    transition: opacity 0.16s ease-out, transform 0.16s ease-out, visibility 0s linear 0.16s;
  }
  .scroll-bottom[data-visible='true'] {
    opacity: 1;
    visibility: visible;
    transform: none;
    transition: opacity 0.16s ease-out, transform 0.16s ease-out;
  }

  .save-status {
    margin: 0 12px;
    padding: 5px 10px;
    border-radius: 8px;
    background: var(--novelist-bg-secondary);
    font-size: 11px;
    color: var(--novelist-text-secondary);
    font-variant-numeric: tabular-nums;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* ---- Composer footer chips (preset / model) ---- */
  .chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 26px;
    min-width: 0;
    padding: 0 6px;
    border-radius: 999px;
    color: var(--novelist-text-secondary);
    cursor: pointer;
    transition: background 80ms, color 80ms;
  }
  .chip:hover {
    color: var(--novelist-text);
    background: var(--novelist-bg-secondary);
  }
  .chip-strong {
    color: var(--novelist-text);
    font-weight: 600;
  }
  .chip :global(.chip-icon) { flex: 0 0 auto; }
  .chip :global(.chip-caret) { flex: 0 0 auto; opacity: 0.55; }
  .chip-label {
    min-width: 0;
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }
  /* The native select stays for keyboard + a11y but is invisible and
     stretched over the chip, so the chip width hugs the visible label. */
  .chip select {
    position: absolute;
    inset: 0;
    width: 100%;
    opacity: 0;
    appearance: none;
    -webkit-appearance: none;
    border: 0;
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .chip:focus-within {
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--novelist-accent) 60%, transparent);
  }

  /* ---- Touch: always-visible actions, 44px targets, no iOS focus zoom ---- */
  @media (hover: none) {
    .msg-actions { opacity: 1; }
  }
  @media (pointer: coarse) {
    .tool,
    .msg-actions button,
    .scroll-bottom {
      width: 44px;
      height: 44px;
    }
    .msg-actions,
    .step-head:not(.static),
    .memory-card summary,
    .starter,
    .edit-actions button,
    .suggestions-bulk button {
      min-height: 44px;
    }
    .chip {
      height: 44px;
      padding: 0 10px;
    }
    .undo-btn,
    .err-actions button,
    .onboarding-card button {
      min-height: 44px;
    }
  }
  :global(html[data-mobile='true']) .edit-box textarea,
  :global(html[data-mobile='true']) .chip select {
    font-size: 16px;
  }
</style>
