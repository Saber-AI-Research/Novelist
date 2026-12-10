import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

import { applyTheme, builtinThemes } from '$lib/themes';

const dark = builtinThemes.find((theme) => theme.dark)!;
const light = builtinThemes.find((theme) => !theme.dark)!;

describe('[contract] applyTheme → native appearance', () => {
  beforeEach(() => invoke.mockClear());

  it.each([
    ['a dark theme', dark, false, true],
    ['a light theme', light, false, false],
    // Forcing the current appearance would also be what `prefers-color-scheme`
    // reports, so the app would never notice the system switching again.
    ['the system theme, currently dark', dark, true, null],
    ['the system theme, currently light', light, true, null],
  ])('%s', async (_name, theme, followsSystem, expected) => {
    applyTheme(theme, followsSystem);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('set_window_appearance', { dark: expected }));
  });
});
