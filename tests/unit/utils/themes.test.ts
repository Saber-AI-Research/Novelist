import { describe, it, expect } from 'vitest';
import { builtinThemes, getThemeById, themeToCSS, type Theme } from '$lib/themes';

describe('builtinThemes', () => {
  it('ships uniquely identified, named themes with the required CSS variables, including sepia, nord, github and dracula', () => {
    const requiredVars = [
      '--novelist-bg',
      '--novelist-text',
      '--novelist-accent',
      '--novelist-border',
    ];
    for (const theme of builtinThemes) {
      for (const v of requiredVars) {
        expect.soft(theme.vars[v], `${theme.id} missing ${v}`).toBeDefined();
      }
      expect.soft(theme.name.length, `${theme.id} name`).toBeGreaterThan(0);
    }
    const ids = builtinThemes.map(t => t.id);
    expect.soft(new Set(ids).size, 'unique IDs').toBe(ids.length);
    for (const id of ['sepia', 'nord', 'github', 'dracula']) {
      expect.soft(ids, id).toContain(id);
    }
  });
});

describe('getThemeById', () => {
  it('resolves the built-in light and dark variants and returns undefined for an unknown id', () => {
    expect.soft(getThemeById('light')?.dark).toBe(false);
    expect.soft(getThemeById('dark')?.dark).toBe(true);
    expect.soft(getThemeById('nonexistent')).toBeUndefined();
  });
});

describe('themeToCSS', () => {
  it('generates a :root block containing every theme variable', () => {
    const theme: Theme = {
      id: 'test',
      name: 'Test',
      dark: false,
      vars: {
        '--novelist-bg': '#ffffff',
        '--novelist-text': '#000000',
      },
    };
    const css = themeToCSS(theme);
    expect.soft(css).toContain(':root {');
    expect.soft(css).toContain('--novelist-bg: #ffffff;');
    expect.soft(css).toContain('--novelist-text: #000000;');
    expect.soft(css).toContain('}');

    const light = builtinThemes[0];
    const lightCss = themeToCSS(light);
    for (const key of Object.keys(light.vars)) {
      expect.soft(lightCss, light.id).toContain(key);
    }
  });
});
