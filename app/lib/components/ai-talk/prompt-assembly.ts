import type { AiContextAttachment } from '$lib/components/ai-shared/attachments';
import { attachmentToContextItem } from '$lib/components/ai-shared/attachments';
import {
  buildContextPack,
  CONTEXT_CHAR_LIMIT,
  contextPackToPrompt,
  type AiContextItem,
} from '$lib/components/ai-shared/context';
import {
  EDIT_SUGGESTION_PROTOCOL,
  splitEditSuggestions,
} from '$lib/components/ai-shared/edit-suggestions';
import type { ChatMessage } from './openai';

export const ACTIVE_FILE_CHAR_BUDGET = 24_000;
const HISTORICAL_TURN_ATTACHMENT_BUDGET = 4_000;

export type TurnAttachmentRecord = {
  id: string;
  kind: AiContextAttachment['kind'];
  label: string;
  path?: string;
  content: string;
  truncated?: boolean;
};

export type ActiveDocumentSnapshot = {
  filePath: string | null;
  fullDoc: string;
  from: number;
  to: number;
};

export type AssemblyHistoryMessage = {
  role: 'user' | 'assistant' | 'system';
  content: string;
  error?: string;
  attachments?: ReadonlyArray<TurnAttachmentRecord>;
};

export type AssembleChatMessagesArgs = {
  systemPrompt: string;
  projectMemory?: string | null;
  activeDocument?: ActiveDocumentSnapshot | null;
  includeCurrentFile: boolean;
  history: ReadonlyArray<AssemblyHistoryMessage>;
  turnContext?: ReadonlyArray<AiContextAttachment>;
};

/**
 * Window a long document around the user's current selection/cursor so long
 * chapters stay within budget while keeping the edited passage intact.
 */
export function windowDocumentAroundSelection(
  fullDoc: string,
  from: number,
  to: number,
  maxChars = ACTIVE_FILE_CHAR_BUDGET,
): { content: string; truncated: boolean } {
  if (maxChars <= 0) {
    return { content: '', truncated: fullDoc.length > 0 };
  }
  if (fullDoc.length <= maxChars) {
    return { content: fullDoc, truncated: false };
  }
  const safeFrom = Math.max(0, Math.min(fullDoc.length, from));
  const safeTo = Math.max(safeFrom, Math.min(fullDoc.length, to));
  const center = Math.floor((safeFrom + safeTo) / 2);
  const start = Math.max(0, Math.min(fullDoc.length - maxChars, center - Math.floor(maxChars / 2)));
  const end = Math.min(fullDoc.length, start + maxChars);
  const headOmitted = start;
  const tailOmitted = fullDoc.length - end;
  const parts: string[] = [];
  if (headOmitted > 0) parts.push(`[...${headOmitted} chars omitted above...]\n\n`);
  parts.push(fullDoc.slice(start, end));
  if (tailOmitted > 0) parts.push(`\n\n[...${tailOmitted} chars omitted below...]`);
  return { content: parts.join(''), truncated: true };
}

function recordToContextItem(record: TurnAttachmentRecord): AiContextItem {
  return attachmentToContextItem({
    id: record.id,
    kind: record.kind,
    label: record.label,
    path: record.path,
    source: 'editor',
    mode: 'full',
    content: record.content,
    estimatedChars: record.content.length,
    truncated: Boolean(record.truncated),
  });
}

function basename(path: string | null | undefined): string | null {
  if (!path) return null;
  const clean = path.split(/[\\/]/).filter(Boolean).pop();
  return clean || path;
}

function buildActiveFileContextItem(doc: ActiveDocumentSnapshot): AiContextItem | null {
  if (!doc.fullDoc.trim()) return null;
  const windowed = windowDocumentAroundSelection(doc.fullDoc, doc.from, doc.to, ACTIVE_FILE_CHAR_BUDGET);
  const name = basename(doc.filePath);
  return {
    id: `current:${doc.filePath ?? 'untitled'}`,
    kind: 'current-file',
    label: name ? `Current file: ${name}` : 'Current file',
    path: doc.filePath ?? undefined,
    content: windowed.content,
    truncated: windowed.truncated,
  };
}

/**
 * Assemble an OpenAI-compatible message list with:
 * - One leading `system` message (persona + conditional edit protocol + project
 *   memory + any `/compact` summary messages folded from history),
 * - Empty/failed assistant turns and raw `error` fields excluded,
 * - Current file (windowed) and turn attachments combined into the user turn,
 * - Strict `user` / `assistant` alternation (no consecutive same-role messages,
 *   no leading `assistant` message).
 */
export function assembleChatMessages(args: AssembleChatMessagesArgs): ChatMessage[] {
  const summaries: string[] = [];
  const rawTurns: AssemblyHistoryMessage[] = [];
  for (const msg of args.history) {
    if (msg.role === 'system') {
      if (msg.content.trim()) summaries.push(msg.content.trim());
      continue;
    }
    if (msg.role === 'assistant' && !msg.content.trim()) {
      continue;
    }
    rawTurns.push(msg);
  }

  let lastUserIdx = -1;
  for (let i = rawTurns.length - 1; i >= 0; i--) {
    if (rawTurns[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const explicitTurnItems: AiContextItem[] =
    args.turnContext && args.turnContext.length > 0
      ? args.turnContext.map(attachmentToContextItem)
      : lastUserIdx >= 0 && rawTurns[lastUserIdx].attachments?.length
        ? rawTurns[lastUserIdx].attachments!.map(recordToContextItem)
        : [];

  const activeDocItem =
    args.includeCurrentFile && args.activeDocument
      ? buildActiveFileContextItem(args.activeDocument)
      : null;

  const hasExplicitCurrentFile = explicitTurnItems.some(
    (item) =>
      item.kind === 'current-file'
      && (item.path ?? null) === (args.activeDocument?.filePath ?? null),
  );

  const finalTurnItems: AiContextItem[] = [...explicitTurnItems];
  if (activeDocItem && !hasExplicitCurrentFile) {
    finalTurnItems.push(activeDocItem);
  }

  const hasEditableContext =
    activeDocItem !== null
    || finalTurnItems.some(
      (item) =>
        item.kind === 'selection'
        || item.kind === 'current-file'
        || item.kind === 'project-file',
    );

  const systemParts: string[] = [];
  if (args.systemPrompt.trim()) systemParts.push(args.systemPrompt.trim());
  if (hasEditableContext) systemParts.push(EDIT_SUGGESTION_PROTOCOL);
  if (args.projectMemory?.trim()) {
    systemParts.push(`## Project Memory\n\n${args.projectMemory.trim()}`);
  }
  if (summaries.length > 0) {
    systemParts.push(`## Earlier Conversation Summary\n\n${summaries.join('\n\n')}`);
  }

  const out: ChatMessage[] = [];
  if (systemParts.length > 0) {
    out.push({ role: 'system', content: systemParts.join('\n\n') });
  }

  const turns: ChatMessage[] = [];
  for (let i = 0; i < rawTurns.length; i++) {
    const msg = rawTurns[i];
    if (turns.length === 0 && msg.role === 'assistant') {
      // Never start conversation history with an orphan assistant message.
      continue;
    }
    let content = msg.content;
    if (msg.role === 'user') {
      if (i === lastUserIdx && finalTurnItems.length > 0) {
        const pack = buildContextPack(msg.content, finalTurnItems, CONTEXT_CHAR_LIMIT);
        content = contextPackToPrompt(pack);
      } else if (i !== lastUserIdx && msg.attachments && msg.attachments.length > 0) {
        const pack = buildContextPack(
          msg.content,
          msg.attachments.map(recordToContextItem),
          HISTORICAL_TURN_ATTACHMENT_BUDGET,
        );
        content = contextPackToPrompt(pack);
      }
    }

    const prev = turns[turns.length - 1];
    if (prev && prev.role === msg.role) {
      prev.content = `${prev.content}\n\n${content}`;
    } else {
      turns.push({ role: msg.role, content });
    }
  }

  return [...out, ...turns];
}

/** Rough token estimate: CJK ≈ 1 token/char, other scripts ≈ 4 chars/token. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    if (/[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch)) cjk++;
  }
  return Math.round(cjk + (text.length - cjk) / 4);
}

export function estimateTurnContextTokens(args: {
  systemPrompt: string;
  projectMemory?: string | null;
  activeDocument?: ActiveDocumentSnapshot | null;
  includeCurrentFile: boolean;
  includeSelection: boolean;
  selectionDismissed?: boolean;
  messages: ReadonlyArray<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  attachments: ReadonlyArray<{ content: string }>;
}): number {
  let total = estimateTokens(args.systemPrompt);
  if (args.projectMemory) total += estimateTokens(args.projectMemory);
  if (args.includeCurrentFile && args.activeDocument?.fullDoc) {
    const windowed = windowDocumentAroundSelection(
      args.activeDocument.fullDoc,
      args.activeDocument.from,
      args.activeDocument.to,
      ACTIVE_FILE_CHAR_BUDGET,
    );
    total += estimateTokens(windowed.content);
  }
  if (
    args.includeSelection
    && !args.selectionDismissed
    && args.activeDocument
    && args.activeDocument.to > args.activeDocument.from
  ) {
    const sel = args.activeDocument.fullDoc.slice(args.activeDocument.from, args.activeDocument.to);
    total += estimateTokens(sel);
  }
  for (const m of args.messages) total += estimateTokens(m.content);
  for (const a of args.attachments) total += estimateTokens(a.content);
  return total;
}

/**
 * Strip `novelist-edit` protocol wrappers when copying or inserting assistant
 * replies so writers get clean prose instead of raw SEARCH/REPLACE markers.
 */
export function cleanAssistantTextForCopy(content: string): string {
  const { body, suggestions } = splitEditSuggestions(content);
  if (suggestions.length === 0) return content;
  const replacements = suggestions.map((s) => s.replace).filter((text) => text.length > 0);
  if (body.trim() && replacements.length > 0) {
    return `${body.trim()}\n\n${replacements.join('\n\n')}`;
  }
  if (replacements.length > 0) {
    return replacements.join('\n\n');
  }
  return body || content;
}
