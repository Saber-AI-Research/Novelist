import { describe, it, expect } from 'vitest';
import {
  ACTIVE_FILE_CHAR_BUDGET,
  assembleChatMessages,
  cleanAssistantTextForCopy,
  estimateTurnContextTokens,
  windowDocumentAroundSelection,
} from '$lib/components/ai-talk/prompt-assembly';
import type { AiContextAttachment } from '$lib/components/ai-shared/attachments';

function selectionAttachment(text: string, path = '/book/ch1.md'): AiContextAttachment {
  return {
    id: `selection:${path}:0:${text.length}:${text.length}`,
    kind: 'selection',
    label: `Selection (${text.length} chars)`,
    path,
    source: 'editor',
    mode: 'excerpt',
    content: text,
    estimatedChars: text.length,
    truncated: false,
  };
}

describe('[precision] windowDocumentAroundSelection', () => {
  it('returns short documents unmodified', () => {
    expect(windowDocumentAroundSelection('hello world', 0, 5, 100)).toEqual({
      content: 'hello world',
      truncated: false,
    });
  });

  it('centers the budget window around the cursor selection with omission markers', () => {
    const doc = `${'A'.repeat(200)}TARGET_SCENE${'B'.repeat(200)}`;
    const res = windowDocumentAroundSelection(doc, 200, 212, 80);
    expect(res.truncated).toBe(true);
    expect(res.content).toContain('TARGET_SCENE');
    expect(res.content).toContain('chars omitted above');
    expect(res.content).toContain('chars omitted below');
  });
});

describe('[precision] assembleChatMessages', () => {
  it('folds persona, edit protocol, project memory, and /compact summaries into one leading system message', () => {
    const msgs = assembleChatMessages({
      systemPrompt: '你是小说编辑。',
      projectMemory: '主角林晚怕黑。',
      activeDocument: {
        filePath: '/book/ch1.md',
        fullDoc: '夜色沉沉，林晚推开木门。',
        from: 0,
        to: 0,
      },
      includeCurrentFile: true,
      history: [
        { role: 'system', content: '前面讨论过第一幕节奏。' },
        { role: 'user', content: '这段气氛如何？' },
      ],
    });

    expect(msgs.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(msgs[0].role).toBe('system');
    expect(msgs[0].content).toContain('你是小说编辑。');
    expect(msgs[0].content).toContain('```novelist-edit');
    expect(msgs[0].content).toContain('主角林晚怕黑。');
    expect(msgs[0].content).toContain('前面讨论过第一幕节奏。');
    expect(msgs.slice(1).map((m) => m.role)).toEqual(['user']);
    expect(msgs[1].content).toContain('夜色沉沉，林晚推开木门。');
    expect(msgs[1].content).toContain('这段气氛如何？');
  });

  it('omits edit protocol when no file or selection context is attached', () => {
    const msgs = assembleChatMessages({
      systemPrompt: 'Helpful assistant.',
      includeCurrentFile: false,
      history: [{ role: 'user', content: '给我三个悬疑开头点子' }],
    });
    expect(msgs).toEqual([
      { role: 'system', content: 'Helpful assistant.' },
      { role: 'user', content: '给我三个悬疑开头点子' },
    ]);
  });

  it('[regression] drops error-only assistant turns and coalesces consecutive user messages into valid alternation', () => {
    const msgs = assembleChatMessages({
      systemPrompt: 'Sys',
      includeCurrentFile: false,
      history: [
        { role: 'assistant', content: '⚠️ Set an API key in Settings first.' },
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '', error: 'HTTP 401: Unauthorized' },
        { role: 'user', content: '第二问' },
      ],
    });
    // Wait: first assistant has text without preceding user so it is dropped;
    // empty failed assistant turn is skipped; consecutive user turns coalesce.
    expect(msgs).toEqual([
      { role: 'system', content: 'Sys' },
      { role: 'user', content: '第一问\n\n第二问' },
    ]);
  });

  it('replays saved user attachments on retry when turnContext is omitted', () => {
    const msgs = assembleChatMessages({
      systemPrompt: 'Sys',
      includeCurrentFile: false,
      history: [
        {
          role: 'user',
          content: '请润色',
          attachments: [
            {
              id: 'selection:/book/ch1.md:0:4:4',
              kind: 'selection',
              label: '已选文本（4 字）',
              path: '/book/ch1.md',
              content: '风雪交加',
            },
          ],
        },
      ],
    });
    expect(msgs[0].content).toContain('```novelist-edit');
    expect(msgs[1].content).toContain('风雪交加');
    expect(msgs[1].content).toContain('请润色');
  });

  it('windows oversized current files to ACTIVE_FILE_CHAR_BUDGET instead of sending unbounded text', () => {
    const giant = '字'.repeat(ACTIVE_FILE_CHAR_BUDGET + 10_000);
    const msgs = assembleChatMessages({
      systemPrompt: 'Sys',
      includeCurrentFile: true,
      activeDocument: { filePath: '/book/long.md', fullDoc: giant, from: 0, to: 0 },
      history: [{ role: 'user', content: '检查一下' }],
    });
    expect(msgs[1].content.length).toBeLessThan(ACTIVE_FILE_CHAR_BUDGET + 1_000);
    expect(msgs[1].content).toContain('chars omitted below');
  });

  it('dedupes when current-file was explicitly passed in turnContext', () => {
    const msgs = assembleChatMessages({
      systemPrompt: 'Sys',
      includeCurrentFile: true,
      activeDocument: { filePath: '/book/ch1.md', fullDoc: '正文内容', from: 0, to: 0 },
      turnContext: [selectionAttachment('正文', '/book/ch1.md')],
      history: [{ role: 'user', content: '改一下' }],
    });
    expect(msgs).toHaveLength(2);
    expect(msgs[1].content).toContain('正文');
    expect(msgs[1].content).toContain('正文内容');
  });
});

describe('[precision] token estimation & copy cleanup', () => {
  it('includes windowed active file, selection, memory, and messages in context token estimate', () => {
    const base = estimateTurnContextTokens({
      systemPrompt: 'abc',
      includeCurrentFile: false,
      includeSelection: false,
      messages: [],
      attachments: [],
    });
    const withFile = estimateTurnContextTokens({
      systemPrompt: 'abc',
      projectMemory: '角色设定',
      activeDocument: { filePath: '/a.md', fullDoc: '春风十里', from: 0, to: 2 },
      includeCurrentFile: true,
      includeSelection: true,
      messages: [{ role: 'user', content: '你好' }],
      attachments: [],
    });
    expect(withFile).toBeGreaterThan(base);
  });

  it('strips novelist-edit protocol fences while keeping prose and replacement text', () => {
    const raw = [
      '修改建议如下：',
      '```novelist-edit',
      'note: 润色',
      '<<<<<<< SEARCH',
      '旧句子。',
      '=======',
      '新句子。',
      '>>>>>>> REPLACE',
      '```',
    ].join('\n');
    expect(cleanAssistantTextForCopy(raw)).toBe('修改建议如下：\n\n新句子。');
    expect(cleanAssistantTextForCopy('普通回复')).toBe('普通回复');
  });
});
