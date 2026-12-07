import { describe, it, expect, afterEach, beforeAll } from 'vitest';

/**
 * [contract] templateI18n — New Project dialog label helpers. Verifies
 * that built-in templates resolve through i18n, user-authored templates
 * pass through their `template.toml` strings, and missing i18n keys fall
 * back to the Rust-provided English defaults.
 */

import { i18n } from '$lib/i18n';
import {
  categoryLabel,
  templateName,
  templateDescription,
} from '$lib/utils/templateI18n';
import type { TemplateInfo } from '$lib/ipc/commands';

const builtin = (id: string, overrides: Partial<TemplateInfo> = {}): TemplateInfo => ({
  id,
  name: `Fallback ${id}`,
  description: `Fallback description for ${id}`,
  category: 'fiction',
  builtin: true,
  ...overrides,
});

const userTpl: TemplateInfo = {
  id: 'my-custom',
  name: 'My Custom Template',
  description: 'A user-authored template from template.toml',
  category: 'custom',
  builtin: false,
};

const originalLocale = i18n.locale;

// zh-CN is lazy-loaded in the app; tests that flip `i18n.locale` directly
// must pre-warm both locales so the translation map is present when they
// read translated strings via `t()`.
beforeAll(async () => {
  await i18n.setLocale('zh-CN');
  await i18n.setLocale('en');
  i18n.locale = originalLocale;
});

afterEach(() => {
  i18n.locale = originalLocale;
});

describe('[contract] templateI18n labels', () => {
  it('resolves categories and built-in template names/descriptions through i18n under zh-CN', () => {
    i18n.locale = 'zh-CN';
    for (const [category, label] of [
      ['general', '通用'],
      ['fiction', '虚构'],
      ['non-fiction', '非虚构'],
      ['personal', '个人'],
      ['custom', '自定义'],
    ]) {
      expect.soft(categoryLabel(category), category).toBe(label);
    }
    for (const [id, name] of [
      ['blank', '空白'],
      ['novel', '小说'],
      ['long-novel', '长篇小说'],
      ['short-story', '短篇小说'],
      ['screenplay', '剧本'],
      ['blog', '博客'],
      ['journal', '日记'],
    ]) {
      expect.soft(templateName(builtin(id)), id).toBe(name);
    }
    expect.soft(templateDescription(builtin('blank'))).toBe('使用默认设置的空项目');
    expect.soft(templateDescription(builtin('long-novel'))).toContain('分卷长篇');
  });

  it('falls back to the raw category and the Rust-provided name/description when the i18n key is missing', () => {
    i18n.locale = 'en';
    expect.soft(categoryLabel('some-unknown-cat')).toBe('some-unknown-cat');
    expect.soft(templateName(builtin('future-template-id', { name: 'Future Template' }))).toBe('Future Template');
    expect.soft(templateDescription(builtin('future-template-id', {
      description: 'A future description',
    }))).toBe('A future description');
  });

  it('uses user template names and descriptions verbatim without i18n lookup', () => {
    i18n.locale = 'zh-CN';
    // Even under zh-CN, a user-authored template's strings come straight
    // from its template.toml — no localization.
    expect.soft(templateName(userTpl)).toBe('My Custom Template');
    expect.soft(templateDescription(userTpl)).toBe(
      'A user-authored template from template.toml',
    );
  });
});
