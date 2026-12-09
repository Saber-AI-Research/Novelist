import { describe, it, expect } from 'vitest';
import { convertTyporaTheme } from '$lib/utils/typora-theme';

describe('convertTyporaTheme', () => {
  it('maps Typora variables and selector colors onto Novelist vars', () => {
    for (const [css, variable, expected] of [
      [':root { --bg-color: #fafafa; }', '--novelist-bg', '#fafafa'],
      [':root { --text-color: #333333; }', '--novelist-text', '#333333'],
      [':root { --primary-color: #0969da; }', '--novelist-accent', '#0969da'],
      [':root { --side-bar-bg-color: #f0f0f0; }', '--novelist-bg-secondary', '#f0f0f0'],
      ['body { background-color: #1e1e1e; color: #d4d4d4; }', '--novelist-bg', '#1e1e1e'],
      ['body { background-color: #1e1e1e; color: #d4d4d4; }', '--novelist-text', '#d4d4d4'],
      ['h1 { color: #111111; }', '--novelist-heading-color', '#111111'],
      ['a { color: #4183c4; }', '--novelist-link-color', '#4183c4'],
      ['code { background-color: #f0f0f0; }', '--novelist-code-bg', '#f0f0f0'],
      // var() references are resolved
      [':root { --primary-color: #0969da; }\n    a { color: var(--primary-color); }', '--novelist-link-color', '#0969da'],
    ]) {
      expect.soft(convertTyporaTheme(css, 'Test').vars[variable], `${variable} from ${css}`).toBe(expected);
    }
  });

  it('detects dark and light themes by background luminance', () => {
    expect.soft(convertTyporaTheme(':root { --bg-color: #1e1e1e; }', 'Dark Test').dark, 'dark').toBe(true);
    expect.soft(convertTyporaTheme(':root { --bg-color: #fafafa; }', 'Light Test').dark, 'light').toBe(false);
  });

  it('names the theme and fills every required Novelist CSS variable', () => {
    const theme = convertTyporaTheme(':root {}', 'My Theme');
    expect(theme.name).toBe('My Theme');
    expect(theme.id).toMatch(/^typora-/);
    const requiredVars = [
      '--novelist-bg',
      '--novelist-bg-secondary',
      '--novelist-bg-tertiary',
      '--novelist-text',
      '--novelist-text-secondary',
      '--novelist-text-tertiary',
      '--novelist-accent',
      '--novelist-border',
      '--novelist-border-subtle',
      '--novelist-heading-color',
      '--novelist-link-color',
      '--novelist-code-bg',
      '--novelist-blockquote-border',
    ];
    for (const v of requiredVars) {
      expect.soft(theme.vars, v).toHaveProperty(v);
      expect.soft(theme.vars[v], v).toBeTruthy();
    }
  });

  it('handles a full Typora theme CSS', () => {
    const css = `
:root {
  --bg-color: #fafafa;
  --text-color: #333333;
  --side-bar-bg-color: #f0f0f0;
  --control-text-color: #777777;
  --primary-color: #428bca;
}
body { background-color: var(--bg-color); color: var(--text-color); }
#write { max-width: 750px; }
h1, h2, h3 { color: #111111; }
a { color: var(--primary-color); }
blockquote { border-left: 4px solid #ddd; color: #666; }
code { background: #f5f5f5; }
    `;
    const theme = convertTyporaTheme(css, 'Full Theme');
    expect(theme.vars['--novelist-bg']).toBe('#fafafa');
    expect(theme.vars['--novelist-text']).toBe('#333333');
    expect(theme.vars['--novelist-bg-secondary']).toBe('#f0f0f0');
    expect(theme.vars['--novelist-accent']).toBe('#428bca');
    expect(theme.vars['--novelist-heading-color']).toBe('#111111');
    expect(theme.vars['--novelist-link-color']).toBe('#428bca');
    expect(theme.vars['--novelist-code-bg']).toBe('#f5f5f5');
    expect(theme.dark).toBe(false);
  });
});
