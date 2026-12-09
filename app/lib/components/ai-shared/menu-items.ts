/**
 * Pure data + filtering for the composer's `/` command and `@` mention
 * popup menus. Lives outside the .svelte components so AiComposer can own
 * keyboard selection (ArrowUp/Down + Tab/Enter) over the same filtered
 * lists the menus render, and so the filtering is unit-testable.
 */

import type { AiContextAttachment } from './attachments';
import { searchAttachmentCandidates } from './attachments';
import { normalizeSlashCommandName } from './context';
import { t } from '$lib/i18n';

export type SlashMenuItem = { id: string; label: string; hint: string };

export const SLASH_MENU_COMMANDS: SlashMenuItem[] = [
  { id: 'rewrite', label: '/rewrite', hint: 'rewrite selected or attached prose' },
  { id: 'summarize', label: '/summarize', hint: 'summarize attached context' },
  { id: 'continue', label: '/continue', hint: 'continue in the same voice' },
  { id: 'translate', label: '/translate', hint: 'translate literary prose' },
  { id: 'line-edit', label: '/line-edit', hint: 'line edit with concrete changes' },
  { id: 'brainstorm', label: '/brainstorm', hint: 'generate story options' },
  { id: 'compact', label: '/compact', hint: 'compress conversation' },
  { id: 'clear', label: '/clear', hint: 'reset current session' },
  { id: 'save', label: '/save', hint: 'save transcript to project' },
];

const SLASH_HINT_KEYS: Record<string, string> = {
  rewrite: 'aiTalk.cmd.rewrite',
  summarize: 'aiTalk.cmd.summarize',
  continue: 'aiTalk.cmd.continue',
  translate: 'aiTalk.cmd.translate',
  'line-edit': 'aiTalk.cmd.lineEdit',
  brainstorm: 'aiTalk.cmd.brainstorm',
  compact: 'aiTalk.cmd.compact',
  clear: 'aiTalk.cmd.clear',
  save: 'aiTalk.cmd.save',
};

export function filterSlashCommands(query: string): SlashMenuItem[] {
  const q = normalizeSlashCommandName(query);
  return SLASH_MENU_COMMANDS
    .map((command) => {
      const key = SLASH_HINT_KEYS[command.id];
      const localized = key ? t(key) : command.hint;
      return {
        command: { ...command, hint: localized === key ? command.hint : localized },
        searchText: `${command.label} ${command.hint} ${localized}`,
      };
    })
    .filter(({ searchText }) => normalizeSlashCommandName(searchText).includes(q))
    .map(({ command }) => command);
}

export type MentionMenuItem = {
  token: string;
  label: string;
  hint: string;
  attachment?: AiContextAttachment;
};

const STATIC_MENTIONS: Array<MentionMenuItem & { hintKey: string }> = [
  { token: '@selection', label: '@selection', hint: 'selected editor text', hintKey: 'aiTalk.mention.selection' },
  { token: '@current', label: '@current', hint: 'current file contents', hintKey: 'aiTalk.mention.current' },
  { token: '@outline', label: '@outline', hint: 'current file heading outline', hintKey: 'aiTalk.mention.outline' },
  { token: '@file:', label: '@file:path', hint: 'attach first matching file', hintKey: 'aiTalk.mention.file' },
  { token: '@folder:', label: '@folder:path', hint: 'attach folder summary', hintKey: 'aiTalk.mention.folder' },
];

export const MENTION_MENU_LIMIT = 8;

function toDynamicMention(item: AiContextAttachment): MentionMenuItem {
  return {
    token: `@${item.id}`,
    label: item.label,
    hint: item.path ?? item.kind,
    attachment: item,
  };
}

export function filterMentionItems(
  query: string,
  candidates: readonly AiContextAttachment[] = [],
): MentionMenuItem[] {
  const q = query.trim().toLowerCase().replace(/^@/, '');
  if (q.startsWith('file:')) {
    const fileQuery = q.slice('file:'.length);
    const fileCandidates = candidates.filter((item) => item.kind === 'project-file');
    return searchAttachmentCandidates(fileCandidates, fileQuery)
      .map(toDynamicMention)
      .slice(0, MENTION_MENU_LIMIT);
  }
  if (q.startsWith('folder:')) {
    const folderQuery = q.slice('folder:'.length);
    const folderCandidates = candidates.filter((item) => item.kind === 'folder-summary');
    return searchAttachmentCandidates(folderCandidates, folderQuery)
      .map(toDynamicMention)
      .slice(0, MENTION_MENU_LIMIT);
  }

  const dynamic = searchAttachmentCandidates(candidates, query).map(toDynamicMention);
  const statics = STATIC_MENTIONS
    .map((m) => {
      const localized = t(m.hintKey);
      return {
        item: {
          token: m.token,
          label: m.label,
          hint: localized === m.hintKey ? m.hint : localized,
        },
        searchText: `${m.label} ${m.hint} ${localized}`,
      };
    })
    .filter(({ searchText }) => searchText.toLowerCase().includes(q))
    .map(({ item }) => item);
  return [...statics, ...dynamic].slice(0, MENTION_MENU_LIMIT);
}
