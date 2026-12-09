import { describe, it, expect, afterEach } from 'vitest';
import {
  matchesShortcut,
  formatShortcut,
  buildShortcutString,
  matchesShortcutQuery,
  isPrimaryModifier,
  platformInfo,
  shortcutsStore,
} from '$lib/stores/shortcuts.svelte';

type KeyOpts = {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
};

/** Create a minimal KeyboardEvent-like object for testing. */
function fakeKeyEvent(opts: KeyOpts): KeyboardEvent {
  return {
    key: opts.key,
    code: opts.code ?? '',
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    shiftKey: opts.shiftKey ?? false,
    altKey: opts.altKey ?? false,
  } as KeyboardEvent;
}

function expectMatches(rows: Array<[KeyOpts, string, boolean]>) {
  for (const [opts, shortcut, expected] of rows) {
    expect.soft(matchesShortcut(fakeKeyEvent(opts), shortcut), `${JSON.stringify(opts)} vs "${shortcut}"`).toBe(expected);
  }
}

describe('matchesShortcut — primary key match', () => {
  it('matches the canonical key case-insensitively with the exact modifiers', () => {
    expectMatches([
      [{ key: 'b', metaKey: true }, 'Cmd+B', true],
      [{ key: 'B', metaKey: true, shiftKey: true }, 'Cmd+Shift+B', true],
      // Regression trap: if this breaks, the command palette keyboard trigger
      // is dead. Do not "simplify" matchesShortcut without re-running this.
      [{ key: 'P', metaKey: true, shiftKey: true }, 'Cmd+Shift+P', true],
      [{ key: 'w', metaKey: true }, 'Cmd+W', true],
      [{ key: ',', metaKey: true }, 'Cmd+,', true],
      [{ key: '\\', metaKey: true }, 'Cmd+\\', true],
      [{ key: 'i', metaKey: true }, 'Cmd+I', true],
      [{ key: '5', metaKey: true, altKey: true }, 'Cmd+Alt+5', true],
    ]);
  });

  it('accepts Ctrl in place of Cmd', () => {
    expectMatches([[{ key: 'b', ctrlKey: true }, 'Cmd+B', true]]);
  });

  it('rejects a missing or extra Shift', () => {
    expectMatches([
      [{ key: 'B', metaKey: true, shiftKey: true }, 'Cmd+B', false],
      [{ key: 'b', metaKey: true }, 'Cmd+Shift+B', false],
      [{ key: 'I', metaKey: true, shiftKey: true }, 'Cmd+I', false],
    ]);
  });

  it('rejects a missing Cmd or Alt', () => {
    expectMatches([
      [{ key: 'b' }, 'Cmd+B', false],
      // Cmd+Alt+5 must not swallow the plain Cmd+5 project-switch combo.
      [{ key: '5', metaKey: true, altKey: false }, 'Cmd+Alt+5', false],
    ]);
  });

  it('matches function keys only without modifiers', () => {
    expectMatches([
      [{ key: 'F11' }, 'F11', true],
      [{ key: 'F11', metaKey: true }, 'F11', false],
    ]);
  });

  it('returns false for empty shortcut', () => {
    expectMatches([[{ key: 'a' }, '', false]]);
  });
});

describe('matchesShortcut — macOS Option+digit/letter (e.code fallback)', () => {
  // On macOS, Option+<digit/letter> produces special glyphs in e.key (⌥1 → "¡",
  // ⌥a → "å"). The fallback looks at e.code (physical key) so right-rail
  // shortcuts still fire.
  it('matches Option glyphs through the physical key code', () => {
    const alt = { metaKey: true, altKey: true };
    expectMatches([
      [{ key: '¡', code: 'Digit1', ...alt }, 'Cmd+Alt+1', true],
      [{ key: '™', code: 'Digit2', ...alt }, 'Cmd+Alt+2', true],
      [{ key: '£', code: 'Digit3', ...alt }, 'Cmd+Alt+3', true],
      [{ key: '¢', code: 'Digit4', ...alt }, 'Cmd+Alt+4', true],
      [{ key: '∞', code: 'Digit5', ...alt }, 'Cmd+Alt+5', true],
      [{ key: 'Ω', code: 'KeyZ', ...alt }, 'Cmd+Alt+Z', true],
      // A literal key that already matches must still pass.
      [{ key: '5', code: 'Digit5', ...alt }, 'Cmd+Alt+5', true],
    ]);
  });

  it('does not match a different physical digit', () => {
    expectMatches([[{ key: '™', code: 'Digit2', metaKey: true, altKey: true }, 'Cmd+Alt+1', false]]);
  });
});

describe('right-panel default shortcut scheme', () => {
  // The right-panel toggles share a modifier combo with the digit matching
  // the button's vertical position. v0.2.4 switched 1..4 to Cmd+Shift for
  // ergonomics; toggle-template remains on Cmd+Alt+5 to avoid the macOS
  // Cmd+Shift+5 (screenshot toolbar) collision. See note in
  // shortcuts.svelte.ts.
  it('ships the documented defaults', () => {
    expect(shortcutsStore.defaults).toMatchObject({
      'command-palette': 'Cmd+Shift+P',
      'toggle-outline': 'Cmd+Shift+1',
      'toggle-draft': 'Cmd+Shift+2',
      'toggle-snapshot': 'Cmd+Shift+3',
      'toggle-stats': 'Cmd+Shift+4',
      'toggle-template': 'Cmd+Alt+5',
    });
  });
});

function expectFormats(rows: Array<[string, string]>, platform: { isMac: boolean }) {
  for (const [input, expected] of rows) {
    expect.soft(formatShortcut(input, platform), input).toBe(expected);
  }
}

describe('formatShortcut — macOS rendering (Apple symbols)', () => {
  const mac = { isMac: true };

  it('renders modifiers as glyphs in Apple order (⌃ ⌥ ⇧ ⌘)', () => {
    expectFormats(
      [
        ['Cmd+B', '⌘B'],
        ['Cmd+\\', '⌘\\'],
        ['Cmd+,', '⌘,'],
        ['Cmd+Shift+P', '⇧⌘P'],
        ['Cmd+Alt+1', '⌥⌘1'],
        ['Cmd+Alt+Z', '⌥⌘Z'],
        // Synthetic — we don't ship a Ctrl+Alt+Shift+Cmd combo but the order matters.
        ['Ctrl+Alt+Shift+Cmd+K', '⌃⌥⇧⌘K'],
        ['F11', 'F11'],
      ],
      mac,
    );
  });

  it('renders named keys as symbols', () => {
    expectFormats(
      [
        ['Cmd+Space', '⌘␣'],
        ['Escape', 'Esc'],
        ['Cmd+ArrowUp', '⌘↑'],
        ['Cmd+ArrowDown', '⌘↓'],
        ['Cmd+ArrowLeft', '⌘←'],
        ['Cmd+ArrowRight', '⌘→'],
      ],
      mac,
    );
  });

  it('returns empty string for empty input', () => {
    expect(formatShortcut('', mac)).toBe('');
  });
});

describe('formatShortcut — non-macOS rendering', () => {
  it('renders Cmd as Ctrl and keeps the remaining text', () => {
    expectFormats(
      [
        ['Cmd+Shift+P', 'Ctrl+Shift+P'],
        ['Cmd+Alt+1', 'Ctrl+Alt+1'],
        ['Cmd+B', 'Ctrl+B'],
        ['F11', 'F11'],
      ],
      { isMac: false },
    );
  });
});

function expectBuilds(rows: Array<[KeyOpts, string | null]>) {
  for (const [opts, expected] of rows) {
    expect.soft(buildShortcutString(fakeKeyEvent(opts)), JSON.stringify(opts)).toBe(expected);
  }
}

describe('buildShortcutString — recording a new binding', () => {
  it('returns null for bare modifier presses', () => {
    expectBuilds([
      [{ key: 'Meta', metaKey: true }, null],
      [{ key: 'Control', ctrlKey: true }, null],
      [{ key: 'Alt', altKey: true }, null],
      [{ key: 'Shift', shiftKey: true }, null],
    ]);
  });

  it('builds canonical strings from e.key', () => {
    expectBuilds([
      [{ key: 'b', metaKey: true }, 'Cmd+B'],
      [{ key: 'P', metaKey: true, shiftKey: true }, 'Cmd+Shift+P'],
      [{ key: 'F11' }, 'F11'],
      [{ key: ' ', metaKey: true }, 'Cmd+Space'],
      [{ key: ',', metaKey: true }, 'Cmd+,'],
      [{ key: '\\', metaKey: true }, 'Cmd+\\'],
    ]);
  });

  it('builds macOS Option bindings from e.code', () => {
    expectBuilds([
      [{ key: '¡', code: 'Digit1', metaKey: true, altKey: true }, 'Cmd+Alt+1'],
      [{ key: 'Ω', code: 'KeyZ', metaKey: true, altKey: true }, 'Cmd+Alt+Z'],
    ]);
  });

  it('round-trips: buildShortcutString → matchesShortcut for all defaults', () => {
    // For every default shortcut, building a synthetic event that should match
    // it and re-matching must return true. This is the tightest invariant we
    // can assert without running real keydowns.
    for (const [, shortcut] of Object.entries(shortcutsStore.defaults)) {
      if (!shortcut) continue;
      const parts = shortcut.split('+');
      const key = parts[parts.length - 1];
      const mods = new Set(parts.slice(0, -1).map(m => m.toLowerCase()));
      // Special-case F-keys and multi-char keys — they don't get shifted.
      const eventKey =
        key.length === 1 && mods.has('shift') ? key.toUpperCase() :
        key.length === 1 ? key.toLowerCase() :
        key;
      const e = fakeKeyEvent({
        key: eventKey,
        metaKey: mods.has('cmd'),
        shiftKey: mods.has('shift'),
        altKey: mods.has('alt'),
      });
      expect(matchesShortcut(e, shortcut), `shortcut "${shortcut}" should self-match`).toBe(true);
    }
  });
});

describe('matchesShortcutQuery — Settings search', () => {
  // Representative row: command-palette → label "Command Palette", canonical
  // "Cmd+Shift+P", display on mac "⇧⌘P".
  const row: [string, string, string] = ['Command Palette', 'Cmd+Shift+P', '⇧⌘P'];

  function expectQueries(rows: Array<[[string, string, string], string, boolean]>) {
    for (const [[label, canonical, display], query, expected] of rows) {
      expect.soft(matchesShortcutQuery(label, canonical, display, query), `"${query}" in ${label}`).toBe(expected);
    }
  }

  it('matches label, canonical, or display text ignoring case and whitespace', () => {
    expectQueries([
      // empty query matches everything
      [row, '', true],
      [row, '   ', true],
      // English and CJK label substrings
      [row, 'palette', true],
      [row, 'COMMAND', true],
      [['命令面板', 'Cmd+Shift+P', '⇧⌘P'], '面板', true],
      [['大纲', 'Cmd+Alt+1', '⌥⌘1'], '大纲', true],
      // canonical shortcut, including a partial prefix
      [row, 'cmd+shift+p', true],
      [row, 'Cmd+Shift+P', true],
      [row, 'shift+p', true],
      // display shortcut (Apple symbols)
      [row, '⇧⌘P', true],
      [row, '⌘p', true],
      // whitespace in the query and in the label
      [row, '⌘ P', true],
      [row, 'cmd + shift + p', true],
      [[' Command  Palette ', 'Cmd+Shift+P', '⇧⌘P'], 'commandpalette', true],
    ]);
  });

  it('returns false when nothing matches', () => {
    expectQueries([
      [row, 'outline', false],
      [row, '⌥F5', false],
    ]);
  });
});

describe('shortcutsStore — overrides and defaults', () => {
  it('lists every command id and keeps editor formatting out of app commands', () => {
    expect(shortcutsStore.allCommandIds).toEqual(
      expect.arrayContaining(['command-palette', 'toggle-outline', 'editor-bold']),
    );
    expect(shortcutsStore.appCommandIds).toContain('command-palette');
    expect(shortcutsStore.appCommandIds).not.toContain('editor-bold');
    expect(shortcutsStore.appCommandIds).not.toContain('editor-italic');
  });

  it('set → get round-trips', () => {
    shortcutsStore.set('go-to-line', 'Cmd+Alt+G');
    expect(shortcutsStore.get('go-to-line')).toBe('Cmd+Alt+G');
    expect(shortcutsStore.isCustomized('go-to-line')).toBe(true);
    shortcutsStore.reset('go-to-line');
    expect(shortcutsStore.get('go-to-line')).toBe(shortcutsStore.defaults['go-to-line']);
    expect(shortcutsStore.isCustomized('go-to-line')).toBe(false);
  });

  it('resetAll clears overrides', () => {
    shortcutsStore.set('go-to-line', 'Cmd+Alt+G');
    shortcutsStore.set('close-tab', 'Cmd+Alt+W');
    shortcutsStore.resetAll();
    expect(shortcutsStore.isCustomized('go-to-line')).toBe(false);
    expect(shortcutsStore.isCustomized('close-tab')).toBe(false);
  });
});

describe('[regression] macOS separation of Ctrl and Cmd shortcuts', () => {
  const originalIsMac = platformInfo.isMac;
  afterEach(() => {
    platformInfo.isMac = originalIsMac;
  });

  it('rejects Ctrl chords against Cmd shortcuts on macOS while allowing Cmd chords', () => {
    platformInfo.isMac = true;
    const cases: Array<[KeyOpts, string, boolean]> = [
      [{ key: '1', code: 'Digit1', ctrlKey: true }, 'Cmd+1', false],
      [{ key: '1', code: 'Digit1', ctrlKey: true, shiftKey: true }, 'Cmd+Shift+1', false],
      [{ key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true }, 'Cmd+Shift+1', false],
      [{ key: '5', code: 'Digit5', ctrlKey: true, altKey: true }, 'Cmd+Alt+5', false],
      [{ key: 'b', ctrlKey: true }, 'Cmd+B', false],
      [{ key: '1', code: 'Digit1', metaKey: true }, 'Cmd+1', true],
      [{ key: '!', code: 'Digit1', metaKey: true, shiftKey: true }, 'Cmd+Shift+1', true],
      [{ key: '∞', code: 'Digit5', metaKey: true, altKey: true }, 'Cmd+Alt+5', true],
      [{ key: 'b', metaKey: true }, 'Cmd+B', true],
    ];
    expectMatches(cases);
  });

  it('records and matches explicit Ctrl bindings separately from Cmd on macOS', () => {
    platformInfo.isMac = true;
    expect(buildShortcutString(fakeKeyEvent({ key: '1', code: 'Digit1', ctrlKey: true }))).toBe('Ctrl+1');
    expect(buildShortcutString(fakeKeyEvent({ key: '1', code: 'Digit1', metaKey: true }))).toBe('Cmd+1');
    expect(matchesShortcut(fakeKeyEvent({ key: '1', code: 'Digit1', ctrlKey: true }), 'Ctrl+1')).toBe(true);
    expect(matchesShortcut(fakeKeyEvent({ key: '1', code: 'Digit1', metaKey: true }), 'Ctrl+1')).toBe(false);
    expect(isPrimaryModifier(fakeKeyEvent({ key: '1', ctrlKey: true }))).toBe(false);
    expect(isPrimaryModifier(fakeKeyEvent({ key: '1', metaKey: true }))).toBe(true);
    expect(isPrimaryModifier(fakeKeyEvent({ key: '1', metaKey: true, ctrlKey: true }))).toBe(false);
  });
});
