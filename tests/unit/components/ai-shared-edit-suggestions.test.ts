import { describe, it, expect } from 'vitest';
import {
  splitEditSuggestions,
  splitEditSuggestionsForDisplay,
  locateSuggestion,
  EDIT_SUGGESTION_PROTOCOL,
} from '$lib/components/ai-shared/edit-suggestions';

function block(body: string): string {
  return '```novelist-edit\n' + body + '```';
}

describe('ai-shared edit-suggestions parser', () => {
  it('parses a single block with note and file headers', () => {
    const text = [
      '我发现一处笔误：',
      block(
        'file: 旧域怪诞.md\nnote: “都”应为“的”\n<<<<<<< SEARCH\n穿越到了小时候都自己身上\n=======\n穿越到了小时候的自己身上\n>>>>>>> REPLACE\n',
      ),
      '其余部分没有问题。',
    ].join('\n\n');
    const { body, suggestions } = splitEditSuggestions(text);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      id: 'edit-0',
      file: '旧域怪诞.md',
      note: '“都”应为“的”',
      search: '穿越到了小时候都自己身上',
      replace: '穿越到了小时候的自己身上',
    });
    expect(body).toContain('我发现一处笔误：');
    expect(body).toContain('其余部分没有问题。');
    expect(body).not.toContain('SEARCH');
  });

  it('parses multiple blocks with stable ordinal ids', () => {
    const text = [
      block('<<<<<<< SEARCH\n张文达\n=======\n张闻达\n>>>>>>> REPLACE\n'),
      block('note: 句号重复\n<<<<<<< SEARCH\n另一个方向的书。。\n=======\n另一个方向的书。\n>>>>>>> REPLACE\n'),
    ].join('\n');
    const { suggestions } = splitEditSuggestions(text);
    expect(suggestions.map((s) => s.id)).toEqual(['edit-0', 'edit-1']);
    expect(suggestions[1].note).toBe('句号重复');
  });

  it('keeps multi-line and empty (deletion) replacement bodies verbatim', () => {
    for (const [label, search, replace] of [
      ['multi-line', '第一行\n第二行', '第一行（改）\n第二行（改）'],
      ['deletion', '多余的句子。', ''],
    ]) {
      const { suggestions } = splitEditSuggestions(
        block(`<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n`),
      );
      expect.soft(suggestions, label).toHaveLength(1);
      expect.soft(suggestions[0]?.search, label).toBe(search);
      expect.soft(suggestions[0]?.replace, label).toBe(replace);
    }
  });

  it('extracts nothing and keeps the text when there is no complete block', () => {
    const text = '这本书整体不错，没有发现错别字。';
    // no blocks: the original text is returned untouched
    expect.soft(splitEditSuggestions(text)).toEqual({ body: text, suggestions: [] });
    for (const [label, input, kept] of [
      // malformed blocks stay in the body instead of being dropped
      ['malformed', block('<<<<<<< SEARCH\n只有搜索没有替换\n'), '只有搜索没有替换'],
      // unterminated blocks are ignored while streaming
      ['unterminated', '```novelist-edit\n<<<<<<< SEARCH\n流式传输中…', '流式传输中…'],
    ]) {
      const { body, suggestions } = splitEditSuggestions(input);
      expect.soft(suggestions, label).toEqual([]);
      expect.soft(body, label).toContain(kept);
    }
  });
});

describe('ai-shared edit-suggestions locator', () => {
  const suggestion = {
    id: 'edit-0',
    search: '小时候都自己',
    replace: '小时候的自己',
  };

  it('locates the exact range of the search text', () => {
    const doc = '主角穿越到了小时候都自己身上。';
    const range = locateSuggestion(doc, suggestion);
    expect(range).toEqual({ from: 6, to: 12 });
    expect(doc.slice(range!.from, range!.to)).toBe(suggestion.search);
  });

  it('returns null when the document no longer contains the text', () => {
    expect(locateSuggestion('已经被改掉的文本。', suggestion)).toBeNull();
  });

  it('matches CRLF documents cleanly when the suggestion uses LF newlines', () => {
    const crlfDoc = '第一行\r\n第二行\r\n第三行';
    const range = locateSuggestion(crlfDoc, {
      id: 'edit-crlf',
      search: '第一行\n第二行',
      replace: '甲\n乙',
    });
    expect(range).toEqual({ from: 0, to: 8 });
    expect(crlfDoc.slice(range!.from, range!.to)).toBe('第一行\r\n第二行');
  });
});

describe('ai-shared edit-suggestions streaming display filter', () => {
  it('conceals an unclosed trailing novelist-edit fence during streaming', () => {
    const partial = '修改如下：\n\n```novelist-edit\nnote: 润色\n<<<<<<< SEARCH\n旧句子';
    const res = splitEditSuggestionsForDisplay(partial, true);
    expect(res.body).toBe('修改如下：');
    expect(res.suggestions).toEqual([]);
    expect(res.pendingSuggestion).toBe(true);
  });

  it('keeps completed suggestions while hiding only a trailing unclosed block', () => {
    const partial = [
      block('<<<<<<< SEARCH\n甲\n=======\n乙\n>>>>>>> REPLACE\n'),
      '```novelist-edit\n<<<<<<< SEARCH\n丙',
    ].join('\n');
    const res = splitEditSuggestionsForDisplay(partial, true);
    expect(res.suggestions).toHaveLength(1);
    expect(res.suggestions[0].replace).toBe('乙');
    expect(res.pendingSuggestion).toBe(true);
  });
});

describe('ai-shared edit-suggestions protocol prompt', () => {
  it('documents the exact fence + markers the parser expects', () => {
    expect(EDIT_SUGGESTION_PROTOCOL).toContain('```novelist-edit');
    expect(EDIT_SUGGESTION_PROTOCOL).toContain('<<<<<<< SEARCH');
    expect(EDIT_SUGGESTION_PROTOCOL).toContain('=======');
    expect(EDIT_SUGGESTION_PROTOCOL).toContain('>>>>>>> REPLACE');
  });
});
