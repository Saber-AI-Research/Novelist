import { en } from '$lib/i18n/locales/en';

const SHORTCUTS_KEY = 'novelist-shortcuts';

/** Map commandId → i18n key for labels. */
const commandI18nKeys: Record<string, string> = {
  'toggle-sidebar': 'command.toggleSidebar',
  'toggle-outline': 'command.toggleOutline',
  'toggle-draft': 'command.toggleDraft',
  'toggle-snapshot': 'command.toggleSnapshot',
  'toggle-stats': 'command.toggleStats',
  'toggle-template': 'command.toggleTemplate',
  'save-current-as-template': 'command.saveCurrentAsTemplate',
  'toggle-zen': 'command.toggleZen',
  'command-palette': 'command.commandPalette',
  'toggle-split': 'command.toggleSplit',
  'new-file': 'command.newFile',
  'open-file': 'command.openFile',
  'open-directory': 'command.openDirectory',
  'export-project': 'command.exportProject',
  'close-tab': 'command.closeTab',
  'rename-file': 'command.renameFile',
  'move-file': 'command.moveFile',
  'open-settings': 'command.openSettings',
  'go-to-line': 'command.goToLine',
  'editor-bold': 'command.bold',
  'editor-italic': 'command.italic',
  'editor-link': 'command.insertLink',
  'editor-heading': 'command.toggleHeading',
  'editor-code-inline': 'command.inlineCode',
  'editor-strikethrough': 'command.strikethrough',
  'toggle-mindmap': 'command.toggleMindmap',
  'toggle-ai-talk': 'command.toggleAiTalk',
  'ai-talk-new-session': 'command.aiTalkNewSession',
  'ai-talk-save-chat': 'command.aiTalkSaveChat',
  'toggle-devtools': 'command.toggleDevtools',
};

/**
 * Right-panel toggles share a single modifier combo (`Cmd+Alt+<digit>`), with
 * the digit matching the button's vertical position in the right rail.
 *
 * Why not letter shortcuts (the old `Cmd+Shift+O/D/S/T` scheme):
 *   - `Cmd+Shift+S` overlaps with "Save As" semantics in most apps.
 *   - `Cmd+Shift+T` is "reopen closed tab" in every browser.
 *   - Letters are arbitrary (T for Stats? S for Snapshot?) — users have to
 *     memorize mappings instead of reading them off the UI.
 *
 * Why not `Cmd+Shift+<digit>`: on macOS, `Cmd+Shift+3/4/5` are reserved by the
 * OS for screenshots, which would silently eat the shortcut.
 *
 * Per user request (v0.2.4): switched right-side panel toggles to
 * `Cmd+Shift+1..4`. macOS users may need to disable the system
 * screenshot shortcuts (System Settings → Keyboard → Shortcuts →
 * Screenshots) or those keystrokes will be eaten by the OS. The
 * trade-off is an easier-to-press chord than `Cmd+Alt`.
 */
const defaultShortcuts: Record<string, string> = {
  'toggle-sidebar': 'Cmd+Shift+B',
  'toggle-outline': 'Cmd+Shift+1',
  'toggle-draft': 'Cmd+Shift+2',
  'toggle-snapshot': 'Cmd+Shift+3',
  'toggle-stats': 'Cmd+Shift+4',
  'toggle-template': 'Cmd+Alt+5',
  'save-current-as-template': '',
  'toggle-zen': 'Cmd+Alt+Z',
  'command-palette': 'Cmd+Shift+P',
  'toggle-split': 'Cmd+\\',
  'new-file': 'Cmd+N',
  'open-file': 'Cmd+Shift+O',
  'open-directory': 'Cmd+O',
  'export-project': 'Cmd+P',
  'close-tab': 'Cmd+W',
  'rename-file': 'Cmd+Shift+R',
  'move-file': 'Cmd+M',
  'open-settings': 'Cmd+,',
  'go-to-line': 'Cmd+G',
  'toggle-mindmap': 'Cmd+Shift+M',

  // AI Talk — native built-in right-side panel.
  // Cmd+Shift+L (talk/Language/Letters) avoids OS/browser conflicts.
  'toggle-ai-talk': 'Cmd+Shift+L',
  // Panel-internal session shortcuts (only fire while the panel owns focus
  // — router checks this in app-shortcuts). Using Cmd+Alt+N keeps Cmd+N
  // (new file) free.
  'ai-talk-new-session': 'Cmd+Alt+N',
  'ai-talk-save-chat': 'Cmd+Alt+S',

  // Editor formatting shortcuts
  'editor-bold': 'Cmd+B',
  'editor-italic': 'Cmd+I',
  'editor-link': 'Cmd+K',
  'editor-heading': 'Cmd+H',
  'editor-code-inline': 'Cmd+E',
  'editor-strikethrough': 'Cmd+Shift+X',

  // Developer — opens native WebView DevTools (only fires when Developer
  // Mode is enabled in Settings; the command handler gates on it).
  'toggle-devtools': 'F12',
};

/** Command IDs that are editor-formatting actions (used to group in Settings). */
export const editorCommandIds = [
  'editor-bold',
  'editor-italic',
  'editor-link',
  'editor-heading',
  'editor-code-inline',
  'editor-strikethrough',
];

function loadOverrides(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SHORTCUTS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {}
  return {};
}

function saveOverrides(overrides: Record<string, string>) {
  localStorage.setItem(SHORTCUTS_KEY, JSON.stringify(overrides));
}

/**
 * Match a KeyboardEvent against a shortcut string like "Cmd+Shift+O" or "F11".
 * Returns true if the event matches.
 *
 * On macOS/iOS (`isMac = true`), Command (`e.metaKey`) and Control (`e.ctrlKey`)
 * are distinct modifiers so `Ctrl+<digit>` never duplicates `Cmd+<digit>`.
 * On Windows/Linux, `Cmd` is the canonical alias for `Ctrl` (`ctrlKey || metaKey`).
 */
export function matchesShortcut(
  e: KeyboardEvent,
  shortcut: string,
  opts?: { isMac?: boolean },
): boolean {
  if (!shortcut) return false;

  const parts = shortcut.split('+');
  const key = parts[parts.length - 1];
  const modifiers = new Set(parts.slice(0, -1).map(m => m.toLowerCase()));

  const needsCmd = modifiers.has('cmd');
  const needsCtrl = modifiers.has('ctrl');
  const needsShift = modifiers.has('shift');
  const needsAlt = modifiers.has('alt');

  const isMac = opts?.isMac ?? platformInfo.isMac;
  if (isMac) {
    if (needsCmd !== e.metaKey) return false;
    if (needsCtrl !== e.ctrlKey) return false;
  } else {
    const mod = e.metaKey || e.ctrlKey;
    if ((needsCmd || needsCtrl) !== mod) return false;
  }
  if (needsShift !== e.shiftKey) return false;
  if (needsAlt !== e.altKey) return false;

  // Normalize the event key for comparison
  let eventKey = e.key;
  if (eventKey === ' ') eventKey = 'Space';

  if (eventKey.toLowerCase() === key.toLowerCase()) return true;

  // macOS: Option+<digit/letter> produces special glyphs in e.key (⌥1 → "¡",
  // ⌥a → "å"). Fall back to e.code so the physical-key shortcut still matches.
  const code = (e as KeyboardEvent & { code?: string }).code;
  if (code) {
    if (/^[0-9]$/.test(key) && code === `Digit${key}`) return true;
    if (/^[a-zA-Z]$/.test(key) && code === `Key${key.toUpperCase()}`) return true;
  }
  return false;
}

/**
 * Case-insensitive substring match of a query against a command's label,
 * canonical shortcut ("Cmd+Shift+P"), and display shortcut ("⇧⌘P"). Whitespace
 * is ignored so "⌘ P" and "cmd + shift + p" both hit the same entry.
 *
 * Empty query matches everything.
 */
export function matchesShortcutQuery(
  label: string,
  canonical: string,
  display: string,
  query: string,
): boolean {
  if (!query.trim()) return true;
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  const q = norm(query);
  return norm(label).includes(q) || norm(canonical).includes(q) || norm(display).includes(q);
}

/** Platform-detection seam. Tests override this via `platformInfo.isMac = …`. */
export const platformInfo = {
  isMac:
    typeof navigator !== 'undefined'
    && /mac|iphone|ipad|ipod/i.test(`${navigator.userAgent || ''} ${navigator.platform || ''}`),
};

/**
 * True when the platform's primary command modifier is pressed without
 * cross-triggering Control on macOS/iOS:
 * - macOS / iOS (`isMac = true`): Command (`e.metaKey`) MUST be true and Control (`e.ctrlKey`) MUST be false.
 * - Windows / Linux (`isMac = false`): `e.ctrlKey || e.metaKey`.
 */
export function isPrimaryModifier(
  e: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>,
  opts?: { isMac?: boolean },
): boolean {
  const isMac = opts?.isMac ?? platformInfo.isMac;
  return isMac ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey || e.metaKey);
}

/**
 * Build the canonical shortcut string ("Cmd+Shift+P") from a KeyboardEvent
 * captured while recording a new binding.
 *
 * Returns `null` for bare modifier presses (Meta/Ctrl/Alt/Shift alone) so the
 * caller can keep listening until a real key is hit.
 */
export function buildShortcutString(
  e: KeyboardEvent,
  opts?: { isMac?: boolean },
): string | null {
  if (['Meta', 'Control', 'Alt', 'Shift'].includes(e.key)) return null;

  const isMac = opts?.isMac ?? platformInfo.isMac;
  const parts: string[] = [];
  if (isMac) {
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.metaKey) parts.push('Cmd');
  } else {
    if (e.metaKey || e.ctrlKey) parts.push('Cmd');
  }
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');

  let key = e.key;
  if (key === ' ') key = 'Space';
  else if (key.length === 1) key = key.toUpperCase();

  // macOS Option+<digit/letter> mangles e.key ("¡", "å", …). Recover the
  // physical key from e.code so the stored canonical form is correct.
  const code = (e as KeyboardEvent & { code?: string }).code;
  if (e.altKey && code) {
    const digit = code.match(/^Digit([0-9])$/);
    if (digit) key = digit[1];
    else {
      const letter = code.match(/^Key([A-Z])$/);
      if (letter) key = letter[1];
    }
  }

  parts.push(key);
  return parts.join('+');
}

/**
 * Render a canonical shortcut string ("Cmd+Alt+1") in a platform-native way:
 *   - macOS: Apple symbols in Apple order — "⌥⌘1", "⇧⌘P"
 *   - Other: Cmd is shown as "Ctrl" — "Ctrl+Alt+1"
 *
 * Shortcuts are always STORED in the canonical "Cmd+Alt+Key" form; this
 * helper is only for display. Tests pass `opts.isMac` to pin the platform.
 */
export function formatShortcut(shortcut: string, opts?: { isMac?: boolean }): string {
  if (!shortcut) return '';
  const parts = shortcut.split('+');
  const rawKey = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1).map(m => m.toLowerCase()));

  const keyLabel =
    rawKey === 'Space' ? '␣' :
    rawKey === 'ArrowUp' ? '↑' :
    rawKey === 'ArrowDown' ? '↓' :
    rawKey === 'ArrowLeft' ? '←' :
    rawKey === 'ArrowRight' ? '→' :
    rawKey === 'Escape' ? 'Esc' :
    rawKey;

  const isMac = opts?.isMac ?? platformInfo.isMac;
  if (isMac) {
    // Apple order: Control ⌃ · Option ⌥ · Shift ⇧ · Command ⌘ · Key — no separators
    let s = '';
    if (mods.has('ctrl')) s += '⌃';
    if (mods.has('alt')) s += '⌥';
    if (mods.has('shift')) s += '⇧';
    if (mods.has('cmd')) s += '⌘';
    return s + keyLabel;
  }

  const out: string[] = [];
  if (mods.has('cmd') || mods.has('ctrl')) out.push('Ctrl');
  if (mods.has('alt')) out.push('Alt');
  if (mods.has('shift')) out.push('Shift');
  out.push(keyLabel);
  return out.join('+');
}

// Lazy reference to the i18n `t` function. We can't import it eagerly because
// the i18n module uses `$state` which only exists in the Svelte compile context.
let _t: ((key: string) => string) | null = null;

/** Resolve a command label — uses i18n `t()` if available, falls back to English. */
function resolveLabel(i18nKey: string): string {
  if (!_t) {
    try {
      // Vite supports dynamic import() but this getter is synchronous.
      // Instead, we rely on the eager import of `en` as fallback.
      // The Svelte compiler will have loaded i18n by the time components render.
      const val = en[i18nKey];
      return typeof val === 'string' ? val : i18nKey.split('.').pop() ?? i18nKey;
    } catch {
      return i18nKey.split('.').pop() ?? i18nKey;
    }
  }
  return _t(i18nKey);
}

/** Called by components to wire up the live i18n function. */
export function initShortcutsI18n(tFn: (key: string) => string) {
  _t = tFn;
}

class ShortcutsStore {
  overrides = $state<Record<string, string>>(loadOverrides());

  get(commandId: string): string {
    return this.overrides[commandId] ?? defaultShortcuts[commandId] ?? '';
  }

  set(commandId: string, shortcut: string) {
    this.overrides = { ...this.overrides, [commandId]: shortcut };
    saveOverrides(this.overrides);
  }

  reset(commandId: string) {
    const { [commandId]: _, ...rest } = this.overrides;
    this.overrides = rest;
    saveOverrides(this.overrides);
  }

  resetAll() {
    this.overrides = {};
    saveOverrides({});
  }

  replaceFromAccount(overrides: Record<string, string>): void {
    saveOverrides(overrides);
    this.overrides = { ...overrides };
  }

  get defaults(): Record<string, string> {
    return defaultShortcuts;
  }

  get labels(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const id of Object.keys(commandI18nKeys)) {
      result[id] = resolveLabel(commandI18nKeys[id]);
    }
    return result;
  }

  get allCommandIds(): string[] {
    return Object.keys(defaultShortcuts);
  }

  /** App-level command IDs (for grouping in Settings). */
  get appCommandIds(): string[] {
    return Object.keys(defaultShortcuts).filter(id => !editorCommandIds.includes(id));
  }

  isCustomized(commandId: string): boolean {
    return commandId in this.overrides;
  }
}

export const shortcutsStore = new ShortcutsStore();
