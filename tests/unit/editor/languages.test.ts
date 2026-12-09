import { describe, it, expect } from 'vitest';
import { LanguageDescription } from '@codemirror/language';
import { codeLanguages } from '$lib/editor/languages';

describe('[precision] codeLanguages', () => {
  it('includes the expected language names', () => {
    const names = codeLanguages.map(d => d.name).sort();
    const expected = [
      'C++', 'CSS', 'Go', 'HTML', 'Java', 'JSON', 'JavaScript',
      'Markdown', 'Python', 'Rust', 'SQL', 'TypeScript', 'XML', 'YAML',
    ].sort();
    expect(names).toEqual(expected);
  });

  it('resolves common aliases via LanguageDescription.matchLanguageName and returns null for unknown ones', () => {
    for (const [alias, expected] of [
      ['rs', 'Rust'],
      ['py', 'Python'],
      ['ts', 'TypeScript'],
      ['jsx', 'JavaScript'],
      ['svg', 'XML'],
      ['yml', 'YAML'],
      ['golang', 'Go'],
      ['hpp', 'C++'],
      ['brainfuck', null],
    ] as const) {
      const match = LanguageDescription.matchLanguageName(codeLanguages, alias);
      expect.soft(match === null ? null : match.name, alias).toBe(expected);
    }
  });

  it('every lazy `load` resolves to a LanguageSupport (or language-like) value', async () => {
    // Resolving every import is heavy but it's the only way coverage sees each
    // `load` arrow. Run in parallel so the whole thing stays under a second.
    const results = await Promise.all(codeLanguages.map(async (desc) => {
      const support = await desc.load();
      return support;
    }));
    for (const r of results) {
      expect(r).toBeDefined();
      // LanguageSupport from CM6 exposes `language` and `extension`.
      expect((r as any).language || (r as any).extension).toBeDefined();
    }
  });
});
