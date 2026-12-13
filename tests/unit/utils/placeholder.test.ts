import { describe, it, expect } from 'vitest';
import { parseTemplate, renderTemplate, isPlaceholder, inferNextName, renameFromH1, isTemplateTitlePlaceholder, renameFromTemplateTitleSlot } from '$lib/utils/placeholder';

describe('parseTemplate', () => {
  it('parses number and title slots into prefix, suffix and slot info', () => {
    expect.soft(parseTemplate('Untitled {N}'), 'Untitled {N}').toEqual({
      raw: 'Untitled {N}',
      hasNumberSlot: true,
      prefix: 'Untitled ',
      suffix: '',
      hasTitleSlot: false,
      titleSlotPosition: null,
      forceStyle: null,
    });
    // {title} alone is a title-only template
    expect.soft(parseTemplate('{title}'), '{title}').toEqual({
      raw: '{title}',
      hasNumberSlot: false,
      prefix: '',
      suffix: '',
      hasTitleSlot: true,
      titleSlotPosition: null,
      forceStyle: null,
    });
    for (const [template, fields] of [
      ['第{N}章', { prefix: '第', suffix: '章', hasTitleSlot: false }],
      ['Chapter {N}', { prefix: 'Chapter ', suffix: '' }],
      ['{N}-{title}', { prefix: '', suffix: '-{title}', hasTitleSlot: true, titleSlotPosition: 'after' }],
    ] as const) {
      expect.soft(parseTemplate(template), template).toMatchObject(fields);
    }
  });

  // Extended placeholder tokens for forced style / padding ({3N}, {CN}, {rN}).
  it('parses forced style and padding tokens; bare {N} stays natural', () => {
    for (const [template, forceStyle] of [
      ['{2N}-{title}', { kind: 'arabic', width: 2 }],
      ['Chapter {3N}', { kind: 'arabic', width: 3 }],
      ['{CN}. {title}', { kind: 'chinese-lower' }],
      ['Part {rN}', { kind: 'roman-upper' }],
      ['第{N}章', null],
    ] as const) {
      expect.soft(parseTemplate(template)?.forceStyle, template).toEqual(forceStyle);
    }
    const padded = parseTemplate('Chapter {3N}');
    expect.soft(padded?.prefix).toBe('Chapter ');
    expect.soft(padded?.suffix).toBe('');
  });

  it('rejects templates with no slot, multiple {N}, no text, or the retired {cN} token', () => {
    for (const template of ['no number', '{N}-{N}', '', '{cN}. {title}']) {
      expect.soft(parseTemplate(template), JSON.stringify(template)).toBeNull();
    }
  });
});

describe('renderTemplate', () => {
  it('renders the number in the given style and places the title', () => {
    for (const [label, template, n, style, title, expected] of [
      ['Untitled 1', 'Untitled {N}', 1, { kind: 'arabic', width: 1 }, null, 'Untitled 1.md'],
      ['chinese-lower', '第{N}章', 1, { kind: 'chinese-lower' }, null, '第一章.md'],
      ['title slot without title', '{N}-{title}', 3, { kind: 'arabic', width: 2 }, null, '03-Untitled.md'],
      ['title slot substituted', '{N}-{title}', 3, { kind: 'arabic', width: 2 }, '开篇', '03-开篇.md'],
      ['no slot: title appended with a space', '第{N}章', 3, { kind: 'chinese-lower' }, '开篇', '第三章 开篇.md'],
      ['closing bracket: title appended without a space', '【第{N}章】', 3, { kind: 'chinese-lower' }, '开篇', '【第三章】开篇.md'],
      ['Untitled {N} replaced by the title', 'Untitled {N}', 1, { kind: 'arabic', width: 1 }, '开篇', '开篇.md'],
    ] as const) {
      expect.soft(renderTemplate(parseTemplate(template)!, n, style, title), label).toBe(expected);
    }
  });
});

describe('renderTemplate — title-only template', () => {
  it('renders the H1 directly, falling back to Untitled.md when empty', () => {
    const t = parseTemplate('{title}')!;
    expect.soft(renderTemplate(t, 0, { kind: 'arabic', width: 1 }, '开篇')).toBe('开篇.md');
    expect.soft(renderTemplate(t, 0, { kind: 'arabic', width: 1 }, null)).toBe('Untitled.md');
  });
});

describe('isPlaceholder', () => {
  it('detects placeholder names', () => {
    for (const name of [
      'Untitled 1.md',
      'Untitled 42.md',
      // 第N章 (chinese-lower or arabic)
      '第三章.md',
      '第3章.md',
      'Chapter 3.md',
      // {N}-Untitled
      '03-Untitled.md',
      '03_Untitled.md',
      '3.Untitled.md',
      // legacy novelist_scratch_<ts>
      'novelist_scratch_1234567890.md',
    ]) {
      expect.soft(isPlaceholder(name), name).toBe(true);
    }
  });

  it('rejects user-named files', () => {
    for (const name of ['开篇.md', 'Hello World.md', '第三章 开篇.md', '03-开篇.md']) {
      expect.soft(isPlaceholder(name), name).toBe(false);
    }
  });
});

describe('inferNextName', () => {
  const defaultTemplate = parseTemplate('Untitled {N}')!;

  it('names the first file of an empty folder from the template', () => {
    for (const [template, expected] of [
      ['Untitled {N}', 'Untitled 1.md'],
      // a user template uses Arabic for {N}
      ['第{N}章', '第1章.md'],
      ['第{CN}章', '第一章.md'],
      ['{3N}-{title}', '001-Untitled.md'],
      ['{CN}. {title}', '一. Untitled.md'],
      ['Chapter {rN}', 'Chapter I.md'],
    ]) {
      expect.soft(inferNextName([], parseTemplate(template)!), template).toBe(expected);
    }
  });

  it('continues an inferred sibling series, keeping width, skipping serial members and bumping collisions', () => {
    for (const [label, siblings, expected] of [
      ['chinese-lower series (≥2 matches)', ['第一章.md', '第二章.md'], '第三章.md'],
      ['arabic series', ['Chapter 1.md', 'Chapter 2.md', 'Chapter 5.md'], 'Chapter 6.md'],
      ['zero-padding width', ['01-intro.md', '02-rising.md'], '03-Untitled.md'],
      ['serial members (序章, 楔子) skipped', ['序章.md', '第一章.md', '第二章.md'], '第三章.md'],
      ['collision bumps the number', ['第一章.md', '第二章.md', '第三章.md'], '第四章.md'],
      ['Untitled fallback bumps on collision', ['Untitled 1.md', 'Untitled 2.md'], 'Untitled 3.md'],
    ] as const) {
      expect.soft(inferNextName([...siblings], defaultTemplate), label).toBe(expected);
    }
  });

  it('needs 2 matches to infer a series by default, but only 1 under a user template', () => {
    expect.soft(inferNextName(['第一章.md', 'notes.md'], defaultTemplate), 'default').toBe('Untitled 1.md');
    expect.soft(inferNextName(['第一章.md', 'notes.md'], parseTemplate('第{N}章')!), 'user template').toBe('第二章.md');
  });

  it('continues a series in a forced-style template', () => {
    for (const [template, siblings, expected] of [
      ['{3N}-{title}', ['001-intro.md', '002-rising.md'], '003-Untitled.md'],
      // 09 → 10 keeps width
      ['{2N}-{title}', ['08-foo.md', '09-bar.md'], '10-Untitled.md'],
      // Even with an Arabic-style sibling the forceStyle wins for new names
      ['{CN}. {title}', ['1. foo.md'], '二. Untitled.md'],
      ['Chapter {rN}', ['Chapter I.md', 'Chapter II.md'], 'Chapter III.md'],
    ] as const) {
      expect.soft(inferNextName([...siblings], parseTemplate(template)!), template).toBe(expected);
    }
  });

  // Regression: a date-prefixed user template (e.g. `{date:YYMMDD}_{N}` resolved
  // to `260508_{N}`) must not have the generic `{N}_{title}` builtin family
  // misinterpret the date prefix as a chapter number — that would produce
  // `260509_Untitled.md` instead of `260508_3.md`.
  describe('date-prefixed user template — bug repro', () => {
    it('user template wins over builtin {N}_{title} when both match (same day)', () => {
      const t = parseTemplate('260508_{N}')!;
      expect(inferNextName(['260508_1.md', '260508_2.md'], t)).toBe('260508_3.md');
    });
    it('cross-day: date-prefixed template gets fresh N=1 even with prior-day siblings', () => {
      // May 9: user template resolved to `260509_{N}`, siblings only from May 8.
      const t = parseTemplate('260509_{N}')!;
      expect(inferNextName(['260508_1.md', '260508_2.md'], t)).toBe('260509_1.md');
    });
    it('user-renamed sibling with implausible date prefix does not derail today', () => {
      const t = parseTemplate('260508_Untitled {N}')!;
      // User has manually renamed an old file to a custom date — still in folder.
      expect(inferNextName(['261225_Special.md'], t)).toBe('260508_Untitled 1.md');
    });
    it('{date}_Untitled {N} same-day increments N, not date', () => {
      const t = parseTemplate('260508_Untitled {N}')!;
      expect(inferNextName(['260508_Untitled 1.md', '260508_Untitled 2.md'], t))
        .toBe('260508_Untitled 3.md');
    });
  });

  it('title-only template: renders Untitled, honors literal text and bumps the suffix on collision', () => {
    const t = parseTemplate('{title}')!;
    expect.soft(inferNextName([], t), 'empty folder').toBe('Untitled.md');
    expect.soft(inferNextName(['Untitled.md'], t), 'one collision').toBe('Untitled 2.md');
    expect.soft(inferNextName(['Untitled.md', 'Untitled 2.md'], t), 'two collisions').toBe('Untitled 3.md');
    expect.soft(inferNextName([], parseTemplate('draft-{title}')!), 'literal text').toBe('draft-Untitled.md');
  });
});

describe('renameFromH1', () => {
  it('renames placeholder files from the H1, keeping numbering and date prefixes', () => {
    for (const [name, h1, expected] of [
      // title-only template: bare Untitled.md takes the sanitized H1
      ['Untitled.md', '第一章 开端', '第一章 开端.md'],
      ['Untitled 1.md', '开篇', '开篇.md'],
      ['第三章.md', '开篇', '第三章 开篇.md'],
      ['Chapter 3.md', 'Opening', 'Chapter 3 Opening.md'],
      ['03-Untitled.md', '开篇', '03-开篇.md'],
      ['03_Untitled.md', 'Opening', '03_Opening.md'],
      // legacy novelist_scratch uses the H1 as the full name
      ['novelist_scratch_1234.md', '开篇', '开篇.md'],
      ['260508_Untitled 1.md', '开篇', '260508_开篇.md'],
      ['20260508-Untitled 3.md', 'Opening', '20260508-Opening.md'],
    ]) {
      expect.soft(renameFromH1(name, h1, []), `${name} + ${h1}`).toBe(expected);
    }
  });

  it('returns null for non-placeholder names and H1s that sanitize to empty', () => {
    // Once the file has a real name, typing more H1s in the body must not
    // re-trigger auto-rename. isPlaceholder is the only gate.
    for (const [name, h1] of [
      ['开篇.md', 'NewTitle'],
      ['开篇.md', 'Second heading'],
      ['Chapter 3 开篇.md', 'Another'],
      ['03-开篇.md', 'Another'],
      ['Untitled 1.md', '   '],
      ['Untitled 1.md', ''],
    ]) {
      expect.soft(renameFromH1(name, h1, []), `${name} + ${JSON.stringify(h1)}`).toBeNull();
    }
  });

  it('collision bumps with " 2"', () => {
    expect.soft(renameFromH1('Untitled 1.md', '开篇', ['开篇.md'])).toBe('开篇 2.md');
    expect.soft(renameFromH1('Untitled 1.md', '开篇', ['开篇.md', '开篇 2.md'])).toBe('开篇 3.md');
  });
});

describe('isTemplateTitlePlaceholder + renameFromTemplateTitleSlot', () => {
  // The production default template renders placeholders the static
  // PLACEHOLDER_PATTERNS list can't know about (第1章-Untitled.md). These
  // template-derived matchers are what make Path A work out of the box.
  const DEFAULT = '第{N}章-{title}';

  it('matches only untitled placeholders of templates with a {title} slot', () => {
    for (const [name, template, expected] of [
      ['第1章-Untitled.md', DEFAULT, true],
      ['第12章-Untitled.md', DEFAULT, true],
      ['第二章-Untitled.md', DEFAULT, true],
      ['第1章-Untitled 2.md', DEFAULT, true], // collision bump
      // titled or foreign names
      ['第1章-开篇.md', DEFAULT, false],
      ['Untitled 1.md', DEFAULT, false],
      ['第1章.md', DEFAULT, false],
      // title-only template
      ['draft-Untitled.md', 'draft-{title}', true],
      ['draft-overview.md', 'draft-{title}', false],
      // templates without a {title} slot
      ['Untitled 1.md', 'Untitled {N}', false],
      ['第1章.md', '第{N}章', false],
    ] as const) {
      expect.soft(isTemplateTitlePlaceholder(name, template), `${name} vs ${template}`).toBe(expected);
    }
  });

  it('fills the title slot, dropping the collision counter and bumping on sibling collision', () => {
    for (const [label, name, h1, siblings, expected] of [
      ['fills the title', '第1章-Untitled.md', '开篇', [], '第1章-开篇.md'],
      ['drops the collision counter', '第1章-Untitled 2.md', '开篇', [], '第1章-开篇.md'],
      ['bumps on sibling collision', '第1章-Untitled.md', '开篇', ['第1章-开篇.md'], '第1章-开篇 2.md'],
      ['H1 sanitizes to empty', '第1章-Untitled.md', '   ', [], null],
      ['name unchanged', '第1章-Untitled.md', 'Untitled', [], null],
    ] as const) {
      expect.soft(renameFromTemplateTitleSlot(name, h1, DEFAULT, [...siblings]), label).toBe(expected);
    }
  });
});
