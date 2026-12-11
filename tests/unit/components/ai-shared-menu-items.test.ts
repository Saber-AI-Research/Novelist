import { describe, it, expect } from 'vitest';
import {
  filterSlashCommands,
  filterMentionItems,
  MENTION_MENU_LIMIT,
  SLASH_MENU_COMMANDS,
} from '$lib/components/ai-shared/menu-items';
import type { AiContextAttachment } from '$lib/components/ai-shared/attachments';

function fileCandidate(path: string, label: string): AiContextAttachment {
  return {
    id: `file:${path}`,
    kind: 'project-file',
    label,
    path,
    source: 'project',
    mode: 'full',
    content: '',
    estimatedChars: 0,
    truncated: false,
  };
}

describe('ai-shared menu-items — slash commands', () => {
  it('returns exactly the built-in writing and control commands for an empty query', () => {
    expect(filterSlashCommands('')).toHaveLength(SLASH_MENU_COMMANDS.length);
    expect(filterSlashCommands('').map((c) => c.id)).toEqual([
      'rewrite',
      'summarize',
      'continue',
      'translate',
      'line-edit',
      'brainstorm',
      'compact',
      'clear',
      'save',
    ]);
  });

  it('filters by case-insensitive label or hint substring', () => {
    const ids = (query: string) => filterSlashCommands(query).map((c) => c.id);
    // label substring, case-insensitive
    expect.soft(ids('RE'), 'RE').toContain('rewrite');
    expect.soft(ids('RE'), 'RE').not.toContain('save');
    // hint text as well as the label
    expect.soft(ids('transcript'), 'transcript').toEqual(['save']);
    // a query that matches nothing
    expect.soft(ids('zzz'), 'zzz').toEqual([]);
  });
});

describe('ai-shared menu-items — mentions', () => {
  it('lists static mentions first for an empty query', () => {
    const items = filterMentionItems('');
    expect(items[0].token).toBe('@selection');
    expect(items.length).toBeLessThanOrEqual(MENTION_MENU_LIMIT);
  });

  it('includes matching dynamic candidates with @-prefixed tokens', () => {
    const items = filterMentionItems('第二章', [fileCandidate('book/第二章.md', '第二章.md')]);
    const dynamic = items.find((m) => m.attachment);
    expect(dynamic?.token).toBe('@file:book/第二章.md');
    expect(dynamic?.label).toBe('第二章.md');
  });

  it('caps the list at the menu limit', () => {
    const candidates = Array.from({ length: 20 }, (_, i) =>
      fileCandidate(`chapter-${i}.md`, `chapter-${i}.md`),
    );
    expect(filterMentionItems('chapter', candidates)).toHaveLength(MENTION_MENU_LIMIT);
  });

  it('filters project files when @file: prefix is present', () => {
    const candidates = [
      fileCandidate('book/ch1.md', 'ch1.md'),
      fileCandidate('book/ch2.md', 'ch2.md'),
      {
        id: 'folder:/book',
        kind: 'folder-summary' as const,
        label: 'book/',
        path: '/book',
        source: 'project' as const,
        mode: 'outline' as const,
        content: '',
        estimatedChars: 0,
        truncated: false,
      },
    ];
    expect(filterMentionItems('file:', candidates).map((m) => m.label)).toEqual(['ch1.md', 'ch2.md']);
    expect(filterMentionItems('file:ch2', candidates).map((m) => m.label)).toEqual(['ch2.md']);
    expect(filterMentionItems('folder:', candidates).map((m) => m.label)).toEqual(['book/']);
  });
});
