/**
 * Novelist Theme System
 *
 * Inspired by Typora / mweb pro — each theme is a set of CSS variable overrides.
 * The active theme is applied by setting CSS variables on :root.
 * "system" follows prefers-color-scheme and maps to light/dark automatically.
 */

export interface Theme {
  id: string;
  name: string;
  /** Whether this is a dark theme (for editor chrome decisions) */
  dark: boolean;
  vars: Record<string, string>;
}

export const builtinThemes: Theme[] = [
  {
    id: 'light',
    name: 'Light',
    dark: false,
    vars: {
      '--novelist-bg': '#faf8f4',
      '--novelist-sheet-bg': '#faf8f4',
      '--novelist-desk-bg': '#f2efe8',
      '--novelist-bg-secondary': '#ebe7dd',
      '--novelist-bg-tertiary': '#e1dcd0',
      '--novelist-text': '#1f1d1a',
      '--novelist-text-secondary': '#5a554c',
      '--novelist-text-tertiary': '#6c665c',
      '--novelist-accent': '#9e553e',
      '--novelist-border': '#dcd7cb',
      '--novelist-border-subtle': '#e5e0d5',
      '--novelist-heading-color': '#171513',
      '--novelist-link-color': '#8f4933',
      '--novelist-code-bg': '#efece4',
      '--novelist-blockquote-border': '#cfc9bc',
    },
  },
  {
    id: 'dark',
    name: 'Dark',
    dark: true,
    vars: {
      '--novelist-bg': '#222429',
      '--novelist-sheet-bg': '#222429',
      '--novelist-desk-bg': '#181a1e',
      '--novelist-bg-secondary': '#1b1d21',
      '--novelist-bg-tertiary': '#2a2d33',
      '--novelist-text': '#dedbd4',
      '--novelist-text-secondary': '#a5a199',
      '--novelist-text-tertiary': '#928e86',
      '--novelist-accent': '#c97e67',
      '--novelist-border': '#2e3137',
      '--novelist-border-subtle': '#26292e',
      '--novelist-heading-color': '#f0ede6',
      '--novelist-link-color': '#d48f79',
      '--novelist-code-bg': '#1c1e22',
      '--novelist-blockquote-border': '#3d4149',
    },
  },
  {
    id: 'sepia',
    name: 'Sepia',
    dark: false,
    vars: {
      '--novelist-bg': '#f5f0e8',
      '--novelist-bg-secondary': '#ebe5d9',
      '--novelist-bg-tertiary': '#dfd8ca',
      '--novelist-text': '#3b3228',
      '--novelist-text-secondary': '#665b4b',
      '--novelist-text-tertiary': '#665c4c',
      '--novelist-accent': '#765819',
      '--novelist-border': '#d8d0c0',
      '--novelist-border-subtle': '#e8e0d2',
      '--novelist-heading-color': '#2a2118',
      '--novelist-link-color': '#7a5c1f',
      '--novelist-code-bg': '#ebe4d4',
      '--novelist-blockquote-border': '#c8bfa8',
    },
  },
  {
    id: 'nord',
    name: 'Nord',
    dark: true,
    vars: {
      '--novelist-bg': '#2e3440',
      '--novelist-bg-secondary': '#3b4252',
      '--novelist-bg-tertiary': '#434c5e',
      '--novelist-text': '#d8dee9',
      '--novelist-text-secondary': '#c0c9d8',
      '--novelist-text-tertiary': '#bac4d3',
      '--novelist-accent': '#a4d4e0',
      '--novelist-border': '#3b4252',
      '--novelist-border-subtle': '#353c4a',
      '--novelist-heading-color': '#eceff4',
      '--novelist-link-color': '#a4d4e0',
      '--novelist-code-bg': '#3b4252',
      '--novelist-blockquote-border': '#4c566a',
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    dark: false,
    vars: {
      '--novelist-bg': '#ffffff',
      '--novelist-bg-secondary': '#f6f8fa',
      '--novelist-bg-tertiary': '#eef1f5',
      '--novelist-text': '#1f2328',
      '--novelist-text-secondary': '#59636e',
      '--novelist-text-tertiary': '#5c6874',
      '--novelist-accent': '#0969da',
      '--novelist-border': '#d0d7de',
      '--novelist-border-subtle': '#e8ecf0',
      '--novelist-heading-color': '#1f2328',
      '--novelist-link-color': '#0969da',
      '--novelist-code-bg': '#f6f8fa',
      '--novelist-blockquote-border': '#d0d7de',
    },
  },
  {
    id: 'dracula',
    name: 'Dracula',
    dark: true,
    vars: {
      '--novelist-bg': '#282a36',
      '--novelist-bg-secondary': '#21222c',
      '--novelist-bg-tertiary': '#343746',
      '--novelist-text': '#f8f8f2',
      '--novelist-text-secondary': '#b5b7cb',
      '--novelist-text-tertiary': '#b0b3c8',
      '--novelist-accent': '#c7a5fb',
      '--novelist-border': '#343746',
      '--novelist-border-subtle': '#2e303e',
      '--novelist-heading-color': '#f8f8f2',
      '--novelist-link-color': '#8be9fd',
      '--novelist-code-bg': '#21222c',
      '--novelist-blockquote-border': '#44475a',
    },
  },
];

const THEME_KEY = 'novelist-theme';
const CUSTOM_THEMES_KEY = 'novelist-custom-themes';

export function loadThemeId(): string {
  try {
    return localStorage.getItem(THEME_KEY) || 'system';
  } catch {
    return 'system';
  }
}

export function saveThemeId(id: string) {
  localStorage.setItem(THEME_KEY, id);
}

/** Load custom (imported) themes from localStorage. */
export function loadCustomThemes(): Theme[] {
  try {
    const raw = localStorage.getItem(CUSTOM_THEMES_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return [];
}

/** Save custom themes to localStorage. */
function saveCustomThemes(themes: Theme[]) {
  localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(themes));
}

/** Add an imported theme. Returns the theme (with potentially deduplicated id). */
export function addCustomTheme(theme: Theme): Theme {
  const customs = loadCustomThemes();
  customs.push(theme);
  saveCustomThemes(customs);
  return theme;
}

/** Remove a custom theme by id. */
export function removeCustomTheme(id: string) {
  const customs = loadCustomThemes().filter(t => t.id !== id);
  saveCustomThemes(customs);
}

/** Get all themes (builtin + custom). */
export function getAllThemes(): Theme[] {
  return [...builtinThemes, ...loadCustomThemes()];
}

export function getThemeById(id: string): Theme | undefined {
  return builtinThemes.find(t => t.id === id) || loadCustomThemes().find(t => t.id === id);
}

/**
 * Resolve "system" to actual light/dark theme.
 */
export function resolveTheme(id: string): Theme {
  if (id === 'system') {
    const prefersDark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    return prefersDark ? builtinThemes[1] : builtinThemes[0];
  }
  return getThemeById(id) || loadCustomThemes().find(t => t.id === id) || builtinThemes[0];
}

/** Choose readable button text independently of whether the page is dark. */
function accentForeground(color: string): string {
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  const rgb = color.match(/^rgb\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)\s*\)$/i);
  const expanded = hex?.length === 3 ? [...hex].map(digit => digit + digit).join('') : hex;
  const channels = expanded ? [0, 2, 4].map(index => parseInt(expanded.slice(index, index + 2), 16))
    : rgb ? rgb.slice(1).map(Number) : null;
  if (!channels || channels.some(channel => channel > 255)) return '#ffffff';
  const linear = channels.map(channel => channel / 255 <= 0.04045
    ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  if (1.05 / (luminance + 0.05) >= 4.5) return '#ffffff';
  return (luminance + 0.05) / 0.0667 >= 4.5 ? '#18242c' : '#000000';
}

/**
 * Apply theme CSS variables to :root.
 */
export function applyTheme(theme: Theme, followsSystem = false) {
  const root = document.documentElement;
  for (const [key, value] of Object.entries(theme.vars)) {
    root.style.setProperty(key, value);
  }
  const bg = theme.vars['--novelist-bg'] ?? '#fcfcfa';
  const bgSecondary = theme.vars['--novelist-bg-secondary'] ?? bg;
  const bgTertiary = theme.vars['--novelist-bg-tertiary'] ?? bgSecondary;
  const accent = theme.vars['--novelist-accent'] ?? '#466b86';
  const error = theme.vars['--novelist-error'] ?? (theme.dark ? '#f5adb4' : '#9f303a');
  const scrollbarMix = theme.dark
    ? { thumb: 34, hover: 52, active: 64 }
    : { thumb: 24, hover: 42, active: 56 };

  // Derived variables that use color-mix
  const border = theme.vars['--novelist-border'] ?? '#dcd7cb';
  root.style.setProperty('--novelist-sheet-bg', theme.vars['--novelist-sheet-bg'] ?? bg);
  root.style.setProperty(
    '--novelist-desk-bg',
    theme.vars['--novelist-desk-bg'] ?? `color-mix(in srgb, ${bgSecondary} 72%, ${bg})`,
  );
  root.style.setProperty(
    '--novelist-sheet-border',
    theme.vars['--novelist-sheet-border'] ?? `color-mix(in srgb, ${border} 85%, transparent)`,
  );
  root.style.setProperty(
    '--novelist-sheet-shadow',
    theme.dark
      ? '0 1px 3px rgba(0, 0, 0, 0.28), 0 14px 36px -12px rgba(0, 0, 0, 0.45)'
      : '0 1px 3px rgba(26, 25, 23, 0.04), 0 12px 32px -14px rgba(26, 25, 23, 0.08)',
  );
  root.style.setProperty('--novelist-bold-color', theme.vars['--novelist-bold-color'] ?? (theme.vars['--novelist-heading-color'] ?? '#171513'));
  root.style.setProperty('--novelist-accent-soft', `color-mix(in srgb, ${accent} 10%, transparent)`);
  root.style.setProperty('--novelist-sidebar-bg', bgSecondary);
  root.style.setProperty('--novelist-sidebar-text', theme.vars['--novelist-text']);
  root.style.setProperty('--novelist-sidebar-hover', `color-mix(in srgb, ${accent} 8%, ${bgSecondary})`);
  root.style.setProperty('--novelist-sidebar-active', `color-mix(in srgb, ${accent} 14%, ${bgSecondary})`);
  root.style.setProperty('--novelist-editor-bg', bg);
  root.style.setProperty('--novelist-error', error);
  root.style.setProperty('--novelist-success', theme.vars['--novelist-success'] ?? (theme.dark ? '#9bd2b1' : '#365c40'));
  root.style.setProperty('--novelist-on-accent', theme.vars['--novelist-on-accent'] ?? accentForeground(accent));
  root.style.setProperty('--novelist-scrollbar-track', theme.vars['--novelist-scrollbar-track'] ?? `color-mix(in srgb, ${bgSecondary} 92%, ${bg})`);
  root.style.setProperty('--novelist-scrollbar-thumb', theme.vars['--novelist-scrollbar-thumb'] ?? `color-mix(in srgb, ${accent} ${scrollbarMix.thumb}%, ${bgTertiary})`);
  root.style.setProperty('--novelist-scrollbar-thumb-hover', theme.vars['--novelist-scrollbar-thumb-hover'] ?? `color-mix(in srgb, ${accent} ${scrollbarMix.hover}%, ${bgTertiary})`);
  root.style.setProperty('--novelist-scrollbar-thumb-active', theme.vars['--novelist-scrollbar-thumb-active'] ?? `color-mix(in srgb, ${accent} ${scrollbarMix.active}%, ${bgTertiary})`);

  // Set color-scheme for scrollbar theming
  root.style.setProperty('color-scheme', theme.dark ? 'dark' : 'light');

  // Sync the native window's appearance so system-drawn chrome matches the
  // content: the macOS title bar (a dark theme otherwise leaves a bright 1px
  // line at the very top) and the iPad/iPhone status bar, keyboard and sheets.
  // The "system" theme must not force one: the webview would report the forced
  // appearance as the system's and never switch again. Best-effort
  // via raw invoke — the typed wrapper only appears in commands.ts after the
  // next tauri-specta codegen run, and calling directly keeps this file free
  // of a circular import through the IPC layer.
  void invokeSetWindowAppearance(followsSystem ? null : theme.dark);
}

async function invokeSetWindowAppearance(dark: boolean | null): Promise<void> {
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_window_appearance', { dark });
  } catch {
    // Not running under Tauri (vitest / browser E2E), or command missing.
  }
}

/**
 * Generate CSS string for HTML export with a specific theme.
 */
export function themeToCSS(theme: Theme): string {
  const lines = [':root {'];
  for (const [key, value] of Object.entries(theme.vars)) {
    lines.push(`  ${key}: ${value};`);
  }
  lines.push('}');
  return lines.join('\n');
}
