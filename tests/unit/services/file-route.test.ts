import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * [contract] services/file-route — claim rule for the cross-window single-
 * file open router. See docs/superpowers/specs/2026-05-19-single-file-open-
 * routing-design.md.
 *
 * Rules (per window):
 *   - Window has a project P → claim iff filePath lives under P.
 *   - Single-file mode with ≥ 1 tab → claim iff filePath shares parent dir
 *     with at least one existing tab.
 *   - Empty window → always claim (fallback).
 */

const { h } = vi.hoisted(() => {
  const projectState = { dirPath: null as string | null };
  const tabsState = { panes: [] as Array<{ tabs: Array<{ filePath: string }> }> };
  return { h: { projectState, tabsState } };
});

vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: {
    get dirPath() { return h.projectState.dirPath; },
  },
}));

vi.mock('$lib/stores/tabs.svelte', () => ({
  tabsStore: {
    get panes() { return h.tabsState.panes; },
  },
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main' }),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock('$lib/ipc/commands', () => ({
  commands: {
    submitFileOpenBid: vi.fn(),
    routeSingleFileOpenCmd: vi.fn(),
  },
}));

vi.mock('$lib/services/cli-open', () => ({
  openFileInNewWindow: vi.fn(),
}));

import { computeCanClaim } from '$lib/services/file-route';

beforeEach(() => {
  h.projectState.dirPath = null;
  h.tabsState.panes = [];
});

describe('computeCanClaim — project-window rule', () => {
  it('claims only files strictly inside the project root', () => {
    h.projectState.dirPath = '/work/novel';
    for (const [filePath, canClaim] of [
      ['/work/novel/ch01.md', true],
      ['/tmp/scratch.md', false],
      // the project root itself: no trailing slash means not inside
      ['/work/novel', false],
    ] as const) {
      expect.soft(computeCanClaim(filePath), filePath).toEqual({ canClaim, hasProject: true });
    }
  });
});

describe('computeCanClaim — single-file rule', () => {
  it('claims a file that shares a parent dir with an existing tab in any pane', () => {
    for (const [label, panes, filePath, expected] of [
      ['same parent dir', [{ tabs: [{ filePath: '/tmp/a.md' }] }], '/tmp/b.md', { canClaim: true, hasProject: false }],
      ['different parent dir', [{ tabs: [{ filePath: '/tmp/a.md' }] }], '/elsewhere/b.md', { canClaim: false, hasProject: false }],
      // looks at all panes, not just the active one
      [
        'match in a non-active pane',
        [{ tabs: [{ filePath: '/tmp/a.md' }] }, { tabs: [{ filePath: '/other/c.md' }] }],
        '/other/d.md',
        { canClaim: true, hasProject: false },
      ],
    ] as const) {
      h.tabsState.panes = panes.map((pane) => ({ tabs: pane.tabs.map((tab) => ({ ...tab })) }));
      expect.soft(computeCanClaim(filePath), label).toEqual(expected);
    }
  });
});

describe('computeCanClaim — empty-window fallback', () => {
  it('claims any file when no project and no tabs', () => {
    expect(computeCanClaim('/any/where.md')).toEqual({
      canClaim: true,
      hasProject: false,
    });
  });
});
