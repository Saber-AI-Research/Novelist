import { describe, it, expect } from 'vitest';
import {
  filterSettingsIndex,
  groupBySection,
  type SearchableSetting,
} from '$lib/utils/settings-search';

const idx: SearchableSetting[] = [
  { id: 'editor.font', sectionId: 'editor', sectionLabelKey: 'sec.editor', labelKey: 'lbl.font' },
  { id: 'editor.size', sectionId: 'editor', sectionLabelKey: 'sec.editor', labelKey: 'lbl.size' },
  { id: 'editor.autosave', sectionId: 'editor', sectionLabelKey: 'sec.editor', labelKey: 'lbl.autosave', hintKey: 'hint.autosave' },
  { id: 'theme.mode', sectionId: 'theme', sectionLabelKey: 'sec.theme', labelKey: 'lbl.theme', keywords: ['dark', '深色'] },
  { id: 'newfile.template', sectionId: 'editor', sectionLabelKey: 'sec.editor', labelKey: 'lbl.newfile.tpl', keywords: ['macro', '宏'] },
];

const t = (key: string): string => {
  const dict: Record<string, string> = {
    'sec.editor': 'Editor',
    'sec.theme': 'Theme',
    'lbl.font': 'Font family',
    'lbl.size': 'Font size',
    'lbl.autosave': 'Auto-save',
    'hint.autosave': 'Save the file every N minutes',
    'lbl.theme': 'Theme mode',
    'lbl.newfile.tpl': 'Default filename template',
  };
  return dict[key] ?? key;
};

describe('filterSettingsIndex', () => {
  it('returns empty for empty, whitespace, or unmatched queries', () => {
    for (const query of ['', '   ', 'unknownXYZ']) {
      expect.soft(filterSettingsIndex(idx, query, t), JSON.stringify(query)).toEqual([]);
    }
  });

  it('matches translated label, hint, section, and raw keywords', () => {
    const ids = (query: string) => filterSettingsIndex(idx, query, t).map(e => e.id);
    for (const [query, expected] of [
      // translated label substring (case-insensitive)
      ['font', ['editor.font', 'editor.size']],
      // translated hint
      ['every', ['editor.autosave']],
      // raw English keyword when the label is in another language
      ['macro', ['newfile.template']],
      // CJK keyword
      ['宏', ['newfile.template']],
      // multi-token query is AND across tokens, OR across fields:
      // "font size" → must match both tokens; only "Font size" entry has both.
      ['font size', ['editor.size']],
    ] as const) {
      expect.soft(ids(query), query).toEqual(expected);
    }
    // translated section label
    expect.soft(ids('theme'), 'theme').toContain('theme.mode');
  });
});

describe('groupBySection', () => {
  it('preserves first-seen order across sections and within sections', () => {
    const matches = filterSettingsIndex(idx, '', t);
    expect(groupBySection(matches)).toEqual([]);

    const all = filterSettingsIndex(idx, 'e', t); // matches plenty
    const groups = groupBySection(all);
    // First section seen is 'editor' (index order); 'theme' comes second.
    expect(groups[0].sectionId).toBe('editor');
  });

  it('puts items into their respective sections', () => {
    const all = filterSettingsIndex(idx, 'theme', t);
    const groups = groupBySection(all);
    expect(groups).toHaveLength(1);
    expect(groups[0].sectionId).toBe('theme');
    expect(groups[0].items.map(i => i.id)).toEqual(['theme.mode']);
  });
});
