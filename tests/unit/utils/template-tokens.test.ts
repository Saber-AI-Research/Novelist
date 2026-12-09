import { describe, expect, it } from 'vitest';
import {
  CURSOR_ANCHOR,
  extractCursorAnchor,
  makeTemplateContext,
  resolveBody,
  resolveFilename,
} from '../../../app/lib/utils/template-tokens';

describe('makeTemplateContext', () => {
  it('formats date and time with leading zeros', () => {
    const ctx = makeTemplateContext({ now: new Date(2026, 0, 4, 5, 7) });
    expect(ctx.date).toBe('2026-01-04');
    expect(ctx.time).toBe('05:07');
    expect(ctx.datetime).toBe('2026-01-04 05:07');
  });

  it('derives the filename stem from the active path', () => {
    for (const [activeFilePath, expected] of [
      ['/proj/chapters/第一章.md', '第一章'],
      // no active file
      [undefined, ''],
      // basename is ".hidden"; stem logic treats a leading-dot-only name as having no extension.
      ['/x/.hidden', '.hidden'],
    ] as const) {
      const ctx = makeTemplateContext({ now: new Date(2026, 0, 1), activeFilePath });
      expect.soft(ctx.filename, String(activeFilePath)).toBe(expected);
    }
  });

  it('derives project name from project dir', () => {
    const ctx = makeTemplateContext({ now: new Date(2026, 0, 1), projectDir: '/Users/me/Documents/MyNovel/' });
    expect(ctx.project).toBe('MyNovel');
  });
});

describe('resolveBody', () => {
  const ctx = makeTemplateContext({
    now: new Date(2026, 3, 20, 14, 5),
    activeFilePath: '/p/draft.md',
    projectDir: '/p',
  });

  it('substitutes known tokens and leaves unknown or malformed tokens verbatim', () => {
    for (const [template, expected] of [
      ['d={date} t={time} f={filename} p={project}', 'd=2026-04-20 t=14:05 f=draft p=p'],
      ['{date}/{date}/{date}', '2026-04-20/2026-04-20/2026-04-20'],
      ['hi {notATemplate} {name} {date}', 'hi {notATemplate} {name} 2026-04-20'],
      // "{date " has a space → not matched; "{time}" matches; "}date}" has trailing without opening → not matched.
      ['{date {time} }date}', '{date 14:05 }date}'],
      // unknown variables stay verbatim even when they carry a fmt suffix
      ['{nonsense:abc}', '{nonsense:abc}'],
    ]) {
      expect.soft(resolveBody(template, ctx), template).toBe(expected);
    }
  });

  it('resolves {date:fmt} / {time:fmt} / {datetime:fmt}', () => {
    expect(resolveBody('{date:YYMMDD}', ctx)).toBe('260420');
    expect(resolveBody('{date:YYYYMMDD}', ctx)).toBe('20260420');
    expect(resolveBody('{time:HHmm}', ctx)).toBe('1405');
    expect(resolveBody('{datetime}', ctx)).toBe('2026-04-20 14:05');
    expect(resolveBody('{datetime:YYYYMMDD-HHmmss}', ctx)).toBe('20260420-140500');
  });

  it('routes "{datetime:timestamp}" and "{datetime:iso}" reserved keywords', () => {
    const out = resolveBody('{datetime:timestamp}', ctx);
    expect(/^\d+$/.test(out)).toBe(true);
    expect(resolveBody('{datetime:iso}', ctx)).toMatch(/^2026-04-20T14:05:00[+-]\d{2}:\d{2}$/);
  });

  it('ignores fmt on non-date variables (filename:foo → filename only)', () => {
    expect(resolveBody('{filename:YYMMDD}', ctx)).toBe('draft');
  });
});

describe('extractCursorAnchor', () => {
  it('returns the first anchor offset and strips every anchor', () => {
    for (const [raw, body, anchor] of [
      // anchor absent → -1
      ['# Title\n\nbody\n', '# Title\n\nbody\n', -1],
      [`# T\n\n${CURSOR_ANCHOR}\n`, '# T\n\n\n', 5],
      // multiple anchors: first offset wins and the rest are silently stripped
      [`A${CURSOR_ANCHOR}B${CURSOR_ANCHOR}C`, 'ABC', 1],
    ] as const) {
      expect.soft(extractCursorAnchor(raw), JSON.stringify(raw)).toEqual({ body, anchor });
    }
  });
});

describe('resolveFilename', () => {
  const ctx = makeTemplateContext({
    now: new Date(2026, 5, 15, 9, 0),
    activeFilePath: '/p/current.md',
    projectDir: '/p/My Project',
  });

  it('substitutes tokens and passes {N}-style numbering placeholders through unchanged', () => {
    // The caller runs inferNextName on the remaining numbering placeholders.
    for (const [template, expected] of [
      ['journal-{date}.md', 'journal-2026-06-15.md'],
      ['sibling-of-{filename}.md', 'sibling-of-current.md'],
      ['{project}-notes.md', 'My Project-notes.md'],
      ['第{N}章 {filename}.md', '第{N}章 current.md'],
      ['ch-{3N}.md', 'ch-{3N}.md'],
      ['第{N}章-{date:YYMMDD}.md', '第{N}章-260615.md'],
    ]) {
      expect.soft(resolveFilename(template, ctx), template).toBe(expected);
    }
  });
});
