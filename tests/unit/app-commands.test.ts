import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { i18n } from '$lib/i18n';
import type * as CommandsModule from '$lib/stores/commands.svelte';

/**
 * [contract] registerAppCommands — central command registration site. We
 * capture every register() call, then exercise a representative sample of
 * handlers to prove wiring (not logic — the downstream units have their
 * own tests).
 */

type RegisterCall = {
  id: string;
  label: string;
  shortcut?: string;
  handler: (...args: unknown[]) => unknown;
};

const { register, shortcuts, uiCalls, projectState, tabsState, extensionState, aiTalkCreate, queueSelection, applyBlockTransform, deleteCurrentParagraph, fmt, translatedKeys } = vi.hoisted(() => {
  const register = vi.fn();
  const shortcuts = new Map<string, string>();
  const uiCalls: string[] = [];
  const projectState = { dirPath: null as null | string };
  const tabsState = {
    activeTab: null as null | { id: string; fileName: string; filePath?: string; content?: string; cursorPosition?: number },
    toggleSplit: vi.fn(),
  };
  const extensionState = {
    activePanelId: null as null | string,
    togglePanel: vi.fn(),
    openPanel: vi.fn((id: string) => { extensionState.activePanelId = id; }),
    closePanel: vi.fn(() => { extensionState.activePanelId = null; }),
  };
  const aiTalkCreate = vi.fn();
  const queueSelection = vi.fn();
  const applyBlockTransform = vi.fn();
  const deleteCurrentParagraph = vi.fn();
  const fmt = {
    toggleWrap: vi.fn(),
    wrapSelection: vi.fn(),
    toggleLinePrefix: vi.fn(),
  };
  const translatedKeys: string[] = [];
  return { register, shortcuts, uiCalls, projectState, tabsState, extensionState, aiTalkCreate, queueSelection, applyBlockTransform, deleteCurrentParagraph, fmt, translatedKeys };
});

vi.mock('$lib/stores/commands.svelte', () => ({
  commandRegistry: { register },
}));

vi.mock('$lib/stores/shortcuts.svelte', () => ({
  shortcutsStore: { get: (id: string) => shortcuts.get(id) ?? `Stub+${id}` },
}));

vi.mock('$lib/stores/ui.svelte', () => ({
  uiStore: new Proxy({}, {
    get: (_t, prop: string) => (...args: unknown[]) => { uiCalls.push(`${prop}(${args.join(',')})`); },
  }),
}));

vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: {
    get activeTab() { return tabsState.activeTab; },
    toggleSplit: tabsState.toggleSplit,
  },
}));

vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: {
    get dirPath() { return projectState.dirPath; },
  },
}));

vi.mock('$lib/stores/extensions.svelte', () => ({
  extensionStore: {
    get activePanelId() { return extensionState.activePanelId; },
    togglePanel: extensionState.togglePanel,
    openPanel: extensionState.openPanel,
    closePanel: extensionState.closePanel,
  },
}));

vi.mock('$lib/components/ai-talk/sessions.svelte', () => ({
  aiTalkSessions: { requestNewSession: aiTalkCreate },
}));

vi.mock('$lib/components/ai-talk/pending-action.svelte', () => ({
  pendingAiTalkAction: { queueSelection },
}));

vi.mock('$lib/editor/formatting', () => fmt);
vi.mock('$lib/editor/block-transform', () => ({ applyBlockTransform }));
vi.mock('$lib/editor/delete-paragraph', () => ({ deleteCurrentParagraph }));

// Dynamic-import targets — vi.mock intercepts both static and dynamic imports.
const simplifiedToTraditional = vi.fn(async (s: string) => `T:${s}`);
const traditionalToSimplified = vi.fn(async (s: string) => `S:${s}`);
const toPinyin = vi.fn(async (s: string) => `P:${s}`);
const markdownToHtml = vi.fn((s: string) => `<p>${s}</p>`);
const markdownToPlainText = vi.fn((s: string) => `plain:${s}`);
const runBenchmark = vi.fn(async (_n: number) => 'bench-ok');
const runReleaseBenchmark = vi.fn(async () => 'release-ok');
const runScrollEditTest = vi.fn(async () => 'scroll-ok');
const checkForUpdates = vi.fn(async (_silent: boolean) => {});
const uploadAllInDocument = vi.fn(async () => ({ successes: [], failures: [] }));

vi.mock('$lib/utils/chinese', () => ({ simplifiedToTraditional, traditionalToSimplified, toPinyin }));
vi.mock('$lib/utils/markdown-copy', () => ({ markdownToHtml, markdownToPlainText }));
vi.mock('$lib/utils/benchmark', () => ({ runBenchmark, runReleaseBenchmark }));
vi.mock('$lib/utils/scroll-edit-test', () => ({ runScrollEditTest }));
vi.mock('$lib/updater', () => ({ checkForUpdates }));
vi.mock('$lib/services/image-host', () => ({ uploadAllInDocument }));
vi.mock('$lib/services/portable', () => ({
  getPortableInfo: async () => ({ enabled: false, dataRoot: '/home/test/.novelist' }),
  portableInfoSync: () => null,
}));

import { registerAppCommands, type AppCommandContext } from '$lib/app-commands';

function ctx(over: Partial<AppCommandContext> = {}): AppCommandContext {
  const noop = vi.fn();
  return {
    t: (k: string) => { translatedKeys.push(k); return k; },
    getActiveEditorView: () => null,
    renameCurrentFile: noop,
    deleteCurrentFile: noop,
    openNewWindow: noop,
    handleNewFile: noop,
    handleNewScratchFile: noop,
    handleOpenFile: noop,
    handleOpenDirectory: noop,
    handleOpenContainingFolder: noop,
    handleCloseTab: noop,
    handleImportFileIntoProject: noop,
    handleGoToLine: noop,
    saveCurrentFileAsTemplate: noop,
    togglePalette: noop,
    openMovePalette: noop,
    toggleProjectSearch: noop,
    openExportDialog: noop,
    openNewProjectDialog: noop,
    toggleMindmapOverlay: noop,
    requestProjectSwitcher: noop,
    ...over,
  };
}

function registered(): RegisterCall[] {
  return register.mock.calls.map((call) => call[0] as RegisterCall);
}

function handlerFor(id: string): RegisterCall['handler'] {
  const h = registered().find((r) => r.id === id);
  if (!h) throw new Error(`command ${id} was not registered`);
  return h.handler;
}

beforeEach(() => {
  register.mockClear();
  shortcuts.clear();
  uiCalls.length = 0;
  translatedKeys.length = 0;
  projectState.dirPath = null;
  tabsState.activeTab = null;
  tabsState.toggleSplit.mockClear();
  extensionState.activePanelId = null;
  extensionState.togglePanel.mockClear();
  extensionState.openPanel.mockClear();
  extensionState.closePanel.mockClear();
  aiTalkCreate.mockClear();
  queueSelection.mockClear();
  applyBlockTransform.mockClear();
  deleteCurrentParagraph.mockClear();
  fmt.toggleWrap.mockClear();
  fmt.wrapSelection.mockClear();
  fmt.toggleLinePrefix.mockClear();
  simplifiedToTraditional.mockClear();
  traditionalToSimplified.mockClear();
  toPinyin.mockClear();
  markdownToHtml.mockClear();
  markdownToPlainText.mockClear();
  runBenchmark.mockClear();
  runReleaseBenchmark.mockClear();
  runScrollEditTest.mockClear();
  checkForUpdates.mockClear();
  uploadAllInDocument.mockClear();
});

describe('[regression] image-host upload-all scope', () => {
  it.each([
    {
      name: 'nested Windows project document',
      projectDir: 'C:\\project',
      filePath: 'C:\\project\\章节\\第一章.md',
      expectedBase: 'C:\\project\\章节',
    },
    {
      name: 'Windows single-file document',
      projectDir: null,
      filePath: 'C:\\Users\\writer\\小说\\第一章.md',
      expectedBase: 'C:\\Users\\writer\\小说',
    },
  ])('uses the document directory for $name', async ({ projectDir, filePath, expectedBase }) => {
    projectState.dirPath = projectDir;
    tabsState.activeTab = { id: 'chapter', fileName: '第一章.md', filePath };
    const view = {
      state: { doc: { toString: () => '![](插图/人物甲.png)' } },
      dispatch: vi.fn(),
    };
    registerAppCommands(ctx({ getActiveEditorView: () => view as never }));

    handlerFor('image-host.upload-all')();

    await vi.waitFor(() => expect(uploadAllInDocument).toHaveBeenCalledTimes(1));
    expect(uploadAllInDocument).toHaveBeenCalledWith('![](插图/人物甲.png)', {
      baseDir: expectedBase,
    });
  });
});

describe('[contract] registerAppCommands — registration shape', () => {
  it('registers every known command exactly once with stable ids', () => {
    registerAppCommands(ctx());
    const ids = registered().map((r) => r.id);
    // Sanity: no dupes.
    expect(new Set(ids).size).toBe(ids.length);
    // Anchor a representative subset — add/remove freely, but core IDs should stay.
    for (const anchor of [
      'toggle-sidebar', 'toggle-outline', 'toggle-zen', 'command-palette',
      'new-file', 'new-project', 'open-directory', 'close-tab',
      'rename-file', 'delete-current-file', 'open-settings', 'go-to-line', 'toggle-mindmap',
      'toggle-ai-talk', 'ai-talk-new-session', 'ai-talk-ask-selection',
      'editor-bold', 'editor-italic', 'editor-link', 'editor-heading', 'editor-delete-paragraph',
      'chinese-s2t', 'chinese-t2s', 'chinese-pinyin',
      'copy-rich-text', 'copy-plain-text',
      'run-benchmark', 'run-scroll-test', 'check-for-updates',
    ]) {
      expect(ids).toContain(anchor);
    }
  });

  it('uses shortcutsStore.get for every command that has a shortcut slot', () => {
    shortcuts.set('toggle-sidebar', 'Mod-1');
    registerAppCommands(ctx());
    const r = registered().find((x) => x.id === 'toggle-sidebar')!;
    expect(r.shortcut).toBe('Mod-1');
  });

  it('[contract] gates desktop-only commands on native capabilities', async () => {
    const { platform } = await import('$lib/stores/platform.svelte');
    registerAppCommands(ctx());
    const availability = (id: string) => {
      const call = register.mock.calls.map((c) => c[0] as RegisterCall & { available?: () => boolean })
        .find((c) => c.id === id)!;
      return call.available?.() ?? true;
    };
    const gated = ['new-window', 'toggle-split', 'open-file', 'open-directory', 'open-containing-folder',
      'toggle-devtools', 'check-for-updates', 'install-cli-shim'];
    for (const id of gated) expect(availability(id), id).toBe(true);
    expect(availability('import-file-into-project')).toBe(false);

    platform.setCapabilities({
      os: 'ios', is_mobile: true, native_menu: false, multi_window: false, pick_directory: false,
      external_processes: false, self_update: false, cli_shim: false, agent_bridge: false, file_watcher: false,
      plugin_install: false, export_formats: [],
    });
    for (const id of gated) expect(availability(id), id).toBe(false);
    projectState.dirPath = '/library/Novel';
    expect(availability('import-file-into-project')).toBe(true);
    projectState.dirPath = null;
    // Editing commands stay available on every platform.
    for (const id of ['editor-bold', 'editor-undo', 'editor-redo', 'editor-cjk-quotes', 'editor-block-quote']) {
      expect(availability(id), id).toBe(true);
    }
  });
});

describe('[contract] ui toggles', () => {
  it('wires sidebar, settings, and split toggles to their stores', () => {
    registerAppCommands(ctx());
    for (const [id, uiCall] of [
      ['toggle-sidebar', 'toggleSidebar()'],
      ['open-settings', 'toggleSettings()'],
    ] as const) {
      uiCalls.length = 0;
      handlerFor(id)();
      expect.soft(uiCalls, id).toContain(uiCall);
    }
    handlerFor('toggle-split')();
    expect.soft(tabsState.toggleSplit, 'toggle-split').toHaveBeenCalled();
  });
});

describe('[contract] new-file branch', () => {
  it('dispatches to handleNewFile with a project open, else to handleNewScratchFile', () => {
    for (const [dirPath, expectProjectFile] of [['/proj', true], [null, false]] as const) {
      register.mockClear();
      const handleNewFile = vi.fn();
      const handleNewScratchFile = vi.fn();
      projectState.dirPath = dirPath;
      registerAppCommands(ctx({ handleNewFile, handleNewScratchFile }));
      handlerFor('new-file')();
      const label = `dirPath=${dirPath}`;
      expect.soft(handleNewFile.mock.calls.length > 0, label).toBe(expectProjectFile);
      expect.soft(handleNewScratchFile.mock.calls.length > 0, label).toBe(!expectProjectFile);
    }
  });
});

describe('[contract] move-file gating', () => {
  it('only opens the move palette when a tab is active AND a project is open', () => {
    const openMovePalette = vi.fn();
    registerAppCommands(ctx({ openMovePalette }));
    handlerFor('move-file')();
    expect(openMovePalette).not.toHaveBeenCalled();

    tabsState.activeTab = { id: 'a', fileName: 'a.md' };
    projectState.dirPath = '/proj';
    handlerFor('move-file')();
    expect(openMovePalette).toHaveBeenCalledTimes(1);
  });
});

describe('[contract] AI panel commands', () => {
  it('toggle-ai-talk clears built-in right panels and flips the active panel', () => {
    registerAppCommands(ctx());
    handlerFor('toggle-ai-talk')();
    expect(uiCalls).toContain('clearRightPanel()');
    expect(extensionState.togglePanel).toHaveBeenCalledWith('ai-talk');
  });

  it('toggle-draft closes active extension panels before toggling draft', () => {
    registerAppCommands(ctx());
    handlerFor('toggle-draft')();
    expect(extensionState.closePanel).toHaveBeenCalled();
    expect(uiCalls).toContain('toggleDraft()');
  });

  it('ai-talk-new-session opens the panel first if it is not already active', () => {
    extensionState.activePanelId = 'mindmap';
    registerAppCommands(ctx());
    handlerFor('ai-talk-new-session')();
    expect(uiCalls).toContain('clearRightPanel()');
    expect(extensionState.openPanel).toHaveBeenCalledWith('ai-talk');
    expect(aiTalkCreate).toHaveBeenCalled();
  });

  it('ai-talk-save-chat fires the DOM event for the active panel to catch', () => {
    extensionState.activePanelId = 'ai-talk';
    registerAppCommands(ctx());
    const heard: string[] = [];
    const listener = (e: Event) => heard.push(e.type);
    window.addEventListener('novelist:ai-talk:save-chat', listener);
    try {
      handlerFor('ai-talk-save-chat')();
    } finally {
      window.removeEventListener('novelist:ai-talk:save-chat', listener);
    }
    expect(heard).toEqual(['novelist:ai-talk:save-chat']);
  });

  it('ai-talk-ask-selection queues non-empty editor selection and opens AI Talk', () => {
    tabsState.activeTab = { id: 'tab-1', fileName: 'ch1.md', filePath: '/proj/ch1.md' };
    const view = {
      state: {
        doc: { toString: () => '风起于青萍之末。' },
        selection: { main: { from: 0, to: 8 } },
      },
    } as any;
    registerAppCommands(ctx({ getActiveEditorView: () => view }));
    handlerFor('ai-talk-ask-selection')();
    expect(queueSelection).toHaveBeenCalledWith({
      tabId: 'tab-1',
      filePath: '/proj/ch1.md',
      fullDoc: '风起于青萍之末。',
      from: 0,
      to: 8,
      text: '风起于青萍之末。',
    });
    expect(uiCalls).toContain('clearRightPanel()');
    expect(extensionState.openPanel).toHaveBeenCalledWith('ai-talk');
  });
});

describe('[contract] editor formatting commands', () => {
  it('applies each formatting command to the active EditorView', () => {
    const view = { id: 'active-editor' } as any;
    registerAppCommands(ctx({ getActiveEditorView: () => view }));
    for (const [id, mock, args] of [
      ['editor-bold', fmt.toggleWrap, [view, '**']],
      ['editor-link', fmt.wrapSelection, [view, '[', '](url)']],
      ['editor-heading', fmt.toggleLinePrefix, [view, '#']],
      ['editor-delete-paragraph', deleteCurrentParagraph, [view]],
    ] as const) {
      handlerFor(id)();
      expect.soft(mock, id).toHaveBeenCalledWith(...args);
    }
  });

  it('does nothing without an active EditorView', () => {
    registerAppCommands(ctx({ getActiveEditorView: () => null }));
    handlerFor('editor-bold')();
    handlerFor('editor-delete-paragraph')();
    expect.soft(fmt.toggleWrap, 'editor-bold').not.toHaveBeenCalled();
    expect.soft(deleteCurrentParagraph, 'editor-delete-paragraph').not.toHaveBeenCalled();
  });
});

describe('[contract] editor block transform commands', () => {
  const expectedCommands = [
    ['editor-block-paragraph', 'paragraph'],
    ['editor-block-heading-1', 'heading-1'],
    ['editor-block-heading-2', 'heading-2'],
    ['editor-block-heading-3', 'heading-3'],
    ['editor-block-heading-4', 'heading-4'],
    ['editor-block-heading-5', 'heading-5'],
    ['editor-block-heading-6', 'heading-6'],
    ['editor-block-quote', 'quote'],
    ['editor-block-unordered-list', 'unordered-list'],
    ['editor-block-ordered-list', 'ordered-list'],
    ['editor-block-task-list', 'task-list'],
    ['editor-block-code-fence', 'code-fence'],
  ] as const;

  it('routes each block command to its target on the active EditorView', () => {
    const view = { id: 'active-editor' } as any;
    registerAppCommands(ctx({ getActiveEditorView: () => view }));

    for (const [id, target] of expectedCommands) {
      applyBlockTransform.mockClear();
      handlerFor(id)();
      expect(applyBlockTransform.mock.calls, id).toEqual([[view, target]]);
    }
  });

  it('does not transform when there is no active EditorView', () => {
    registerAppCommands(ctx({ getActiveEditorView: () => null }));

    for (const [id] of expectedCommands) handlerFor(id)();

    expect(applyBlockTransform).not.toHaveBeenCalled();
  });
});

describe('[contract] chinese text commands', () => {
  function viewWith(doc: string, from: number, to: number) {
    return {
      state: {
        doc: { length: doc.length, toString: () => doc },
        selection: { main: { from, to } },
        sliceDoc: (a: number, b: number) => doc.slice(a, b),
      },
      dispatch: vi.fn(),
    } as any;
  }

  it('chinese-s2t replaces the whole doc when there is no selection', async () => {
    const v = viewWith('你好', 0, 0);
    registerAppCommands(ctx({ getActiveEditorView: () => v }));
    await (handlerFor('chinese-s2t')() as unknown as Promise<void>);
    expect(simplifiedToTraditional).toHaveBeenCalledWith('你好');
    expect(v.dispatch).toHaveBeenCalledWith({ changes: { from: 0, to: 2, insert: 'T:你好' } });
  });

  it('chinese-t2s replaces the selection and reselects the converted range', async () => {
    const v = viewWith('hello', 1, 4);
    registerAppCommands(ctx({ getActiveEditorView: () => v }));
    await (handlerFor('chinese-t2s')() as unknown as Promise<void>);
    expect(traditionalToSimplified).toHaveBeenCalledWith('ell');
    expect(v.dispatch).toHaveBeenCalledWith({
      changes: { from: 1, to: 4, insert: 'S:ell' },
      selection: { anchor: 1, head: 1 + 'S:ell'.length },
    });
  });

  it('chinese-pinyin no-ops when there is no selection', async () => {
    const v = viewWith('abc', 2, 2);
    registerAppCommands(ctx({ getActiveEditorView: () => v }));
    await (handlerFor('chinese-pinyin')() as unknown as Promise<void>);
    expect(toPinyin).not.toHaveBeenCalled();
  });

  it('chinese-pinyin writes the pinyin text to the clipboard', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const v = viewWith('你好世界', 0, 4);
    registerAppCommands(ctx({ getActiveEditorView: () => v }));
    await (handlerFor('chinese-pinyin')() as unknown as Promise<void>);
    expect(toPinyin).toHaveBeenCalledWith('你好世界');
    expect(writeText).toHaveBeenCalledWith('P:你好世界');
  });

  it('every chinese command no-ops when there is no active view', async () => {
    registerAppCommands(ctx({ getActiveEditorView: () => null }));
    await (handlerFor('chinese-s2t')() as unknown as Promise<void>);
    await (handlerFor('chinese-t2s')() as unknown as Promise<void>);
    await (handlerFor('chinese-pinyin')() as unknown as Promise<void>);
    expect(simplifiedToTraditional).not.toHaveBeenCalled();
    expect(traditionalToSimplified).not.toHaveBeenCalled();
    expect(toPinyin).not.toHaveBeenCalled();
  });
});

describe('[contract] copy-rich-text / copy-plain-text', () => {
  type TestView = {
    state: {
      doc: { length: number; toString: () => string };
      selection: { main: { from: number; to: number } };
      sliceDoc: (from: number, to: number) => string;
    };
    focus: ReturnType<typeof vi.fn>;
    dispatch: ReturnType<typeof vi.fn>;
  };

  function viewWith(doc: string, from: number, to: number): TestView {
    return {
      state: {
        doc: { length: doc.length, toString: () => doc },
        selection: { main: { from, to } },
        sliceDoc: (a: number, b: number) => doc.slice(a, b),
      },
      focus: vi.fn(),
      dispatch: vi.fn(),
    };
  }

  it('restores a selection displaced while clipboard work is pending', async () => {
    let view: TestView;
    const writeText = vi.fn(async () => {
      view.state.selection.main = { from: 6, to: 6 };
    });
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText } });
    view = viewWith('large selection', 0, 6);
    registerAppCommands(ctx({ getActiveEditorView: () => view as never }));
    await (handlerFor('copy-plain-text')() as unknown as Promise<void>);
    expect(view.dispatch).toHaveBeenCalledWith({ selection: { anchor: 0, head: 6 } });
    expect(view.focus).toHaveBeenCalledOnce();
  });


  it('copy-rich-text writes HTML+plain when ClipboardItem succeeds', async () => {
    const write = vi.fn(async () => {});
    const writeText = vi.fn();
    // Provide ClipboardItem (happy-dom doesn't ship one by default).
    (globalThis as any).ClipboardItem = class { constructor(public data: Record<string, Blob>) {} };
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    });
    const v = viewWith('# hi', 0, 0);
    registerAppCommands(ctx({ getActiveEditorView: () => v as unknown as EditorView }));
    await (handlerFor('copy-rich-text')() as unknown as Promise<void>);
    expect(write).toHaveBeenCalled();
  });

  it('copy-rich-text falls back to writeText when ClipboardItem write rejects', async () => {
    const write = vi.fn(async () => { throw new Error('denied'); });
    const writeText = vi.fn(async () => {});
    (globalThis as any).ClipboardItem = class { constructor(public data: Record<string, Blob>) {} };
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { write, writeText },
    });
    const v = viewWith('hello', 0, 0);
    registerAppCommands(ctx({ getActiveEditorView: () => v as unknown as EditorView }));
    await (handlerFor('copy-rich-text')() as unknown as Promise<void>);
    expect(write).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('copy-plain-text writes the markdown-stripped text', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const v = viewWith('# Title\nbody', 0, 0);
    registerAppCommands(ctx({ getActiveEditorView: () => v as unknown as EditorView }));
    await (handlerFor('copy-plain-text')() as unknown as Promise<void>);
    expect(writeText).toHaveBeenCalledWith('plain:# Title\nbody');
  });

  it('both copy commands no-op with no active view', async () => {
    registerAppCommands(ctx({ getActiveEditorView: () => null }));
    await (handlerFor('copy-rich-text')() as unknown as Promise<void>);
    await (handlerFor('copy-plain-text')() as unknown as Promise<void>);
    expect(markdownToHtml).not.toHaveBeenCalled();
    expect(markdownToPlainText).not.toHaveBeenCalled();
  });
});

describe('[contract] diagnostics', () => {
  beforeEach(() => {
    (globalThis as any).alert = vi.fn();
  });

  it('run-benchmark and run-scroll-test alert their results', async () => {
    registerAppCommands(ctx());
    await (handlerFor('run-benchmark')() as unknown as Promise<void>);
    expect.soft(runBenchmark, 'run-benchmark').toHaveBeenCalledWith(150000);
    expect.soft((globalThis as any).alert, 'run-benchmark').toHaveBeenCalledWith('bench-ok');
    await (handlerFor('run-scroll-test')() as unknown as Promise<void>);
    expect.soft(runScrollEditTest, 'run-scroll-test').toHaveBeenCalled();
    expect.soft((globalThis as any).alert, 'run-scroll-test').toHaveBeenCalledWith('scroll-ok');
  });

  it('check-for-updates delegates with silent=false and awaits checkForUpdates before resolving', async () => {
    let resolveCheck: (() => void) | null = null;
    const checkPromise = new Promise<void>((res) => { resolveCheck = () => res(); });
    checkForUpdates.mockImplementationOnce(() => checkPromise);
    registerAppCommands(ctx());

    const handler = handlerFor('check-for-updates');
    const handlerResult = handler() as unknown as Promise<void>;

    let resolved = false;
    handlerResult.then(() => { resolved = true; });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(checkForUpdates).toHaveBeenCalledWith(false);
    expect(resolved).toBe(false);
    expect(resolveCheck).not.toBeNull();

    resolveCheck!();
    await handlerResult;
    expect(resolved).toBe(true);
  });

  it('check-for-updates handler swallows rejection from checkForUpdates so nothing leaks after registry execute returns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    checkForUpdates.mockImplementationOnce(() => Promise.reject(new Error('dispatch failure')));
    registerAppCommands(ctx());

    const handler = handlerFor('check-for-updates');
    await expect(handler() as unknown as Promise<void>).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('[contract] high-level handlers delegate to ctx', () => {
  it('routes each high-level command to its ctx handler exactly once', () => {
    for (const [id, key] of [
      // destructive file command: routed through the App-owned deletion lifecycle
      ['delete-current-file', 'deleteCurrentFile'],
      ['new-window', 'openNewWindow'],
      ['new-project', 'openNewProjectDialog'],
      ['switch-project', 'requestProjectSwitcher'],
      ['open-file', 'handleOpenFile'],
      ['open-directory', 'handleOpenDirectory'],
      ['open-containing-folder', 'handleOpenContainingFolder'],
      ['export-project', 'openExportDialog'],
      ['close-tab', 'handleCloseTab'],
      ['rename-file', 'renameCurrentFile'],
      ['go-to-line', 'handleGoToLine'],
      ['toggle-mindmap', 'toggleMindmapOverlay'],
      ['save-current-as-template', 'saveCurrentFileAsTemplate'],
      ['command-palette', 'togglePalette'],
      ['project-search', 'toggleProjectSearch'],
    ] as const) {
      register.mockClear();
      const fn = vi.fn();
      registerAppCommands(ctx({ [key]: fn } as any));
      handlerFor(id)();
      expect.soft(fn, `${id} → ctx.${key}`).toHaveBeenCalledTimes(1);
    }
  });
});

describe('[regression] async editor commands apply to the live document', () => {
  function realView(doc: string) {
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    return new EditorView({ state: EditorState.create({ doc }), parent });
  }

  it('upload-all writes URLs at the links\' current positions after typing during the upload', async () => {
    tabsState.activeTab = { id: 'a', fileName: 'a.md', filePath: '/p/a.md' };
    const view = realView('![a](img/a.png)\n![b](img/b.png)\n');
    uploadAllInDocument.mockImplementationOnce((async () => {
      view.dispatch({ changes: { from: 0, insert: 'typed meanwhile\n' } });
      return {
        successes: [
          { original: 'img/a.png', url: 'https://cdn/a.png' },
          { original: 'img/b.png', url: 'https://cdn/b.png' },
        ],
        failures: [],
      };
    }) as never);
    registerAppCommands(ctx({ getActiveEditorView: () => view }));

    await (handlerFor('image-host.upload-all')() as unknown as Promise<void>);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain('https://cdn/b.png'));

    expect(view.state.doc.toString()).toBe('typed meanwhile\n![a](https://cdn/a.png)\n![b](https://cdn/b.png)\n');
    view.destroy();
  });

  it('upload-all replaces an image referenced twice once per occurrence', async () => {
    tabsState.activeTab = { id: 'a', fileName: 'a.md', filePath: '/p/a.md' };
    const view = realView('![x](img/x.png) and ![y](img/x.png)');
    uploadAllInDocument.mockImplementationOnce((async () => ({
      successes: [
        { original: 'img/x.png', url: 'https://cdn/x.png' },
        { original: 'img/x.png', url: 'https://cdn/x.png' },
      ],
      failures: [],
    })) as never);
    registerAppCommands(ctx({ getActiveEditorView: () => view }));

    await (handlerFor('image-host.upload-all')() as unknown as Promise<void>);
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain('https://cdn/x.png'));

    expect(view.state.doc.toString()).toBe('![x](https://cdn/x.png) and ![y](https://cdn/x.png)');
    view.destroy();
  });

  it('chinese-s2t does not overwrite text typed while the dictionary loads', async () => {
    const view = realView('简体');
    simplifiedToTraditional.mockImplementationOnce(async (s: string) => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: '新字' } });
      return `T:${s}`;
    });
    registerAppCommands(ctx({ getActiveEditorView: () => view }));

    await (handlerFor('chinese-s2t')() as unknown as Promise<void>);

    expect(view.state.doc.toString()).toBe('简体新字');
    view.destroy();
  });
});

describe('[regression] palette labels follow the active language', () => {
  it('re-resolves label and secondary label after switching locale', async () => {
    // The registry module is mocked above; this test needs its real resolver.
    const { getSecondaryLabel } = await vi.importActual<typeof CommandsModule>('$lib/stores/commands.svelte');
    await i18n.setLocale('en');
    await i18n.preloadAll();
    registerAppCommands(ctx());
    const cmd = registered().find((r) => r.id === 'toggle-sidebar')! as unknown as CommandsModule.Command;
    const english = i18n.tIn('en', 'command.toggleSidebar');
    const chinese = i18n.tIn('zh-CN', 'command.toggleSidebar');
    expect(english).not.toBe(chinese);

    expect(cmd.label).toBe(english);
    expect(getSecondaryLabel(cmd)).toBe(chinese);

    await i18n.setLocale('zh-CN');
    expect(cmd.label).toBe(chinese);
    expect(getSecondaryLabel(cmd)).toBe(english);

    await i18n.setLocale('en');
  });
});
