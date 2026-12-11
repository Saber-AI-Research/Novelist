import { describe, it, expect } from 'vitest';
import { applyFoldLevel, type MindmapNode } from '../../../app/lib/utils/mindmap';

function makeTree(): MindmapNode {
  // depth 0: root
  //   depth 1: A  (has children)
  //     depth 2: A1  (has children)
  //       depth 3: A1a
  //     depth 2: A2  (leaf)
  //   depth 1: B  (leaf)
  return {
    depth: 0,
    payload: {},
    children: [
      {
        depth: 1,
        payload: {},
        children: [
          {
            depth: 2,
            payload: {},
            children: [{ depth: 3, payload: {} }],
          },
          { depth: 2, payload: {} },
        ],
      },
      { depth: 1, payload: {} },
    ],
  };
}

describe('applyFoldLevel', () => {
  it('fully expands every node when level is null', () => {
    const root = makeTree();
    applyFoldLevel(root, null);
    expect(root.payload?.fold).toBe(0);
    expect(root.children?.[0].payload?.fold).toBe(0);
    expect(root.children?.[0].children?.[0].payload?.fold).toBe(0);
    expect(root.children?.[0].children?.[0].children?.[0].payload?.fold).toBe(0);
    expect(root.children?.[1].payload?.fold).toBe(0);
  });

  it('folds the first node with children at or deeper than the level and returns the root', () => {
    const level1 = makeTree();
    applyFoldLevel(level1, 1);
    // root (depth 0) < 1 → expanded
    expect.soft(level1.payload?.fold, 'level 1: root').toBe(0);
    // A (depth 1) has children → folded
    expect.soft(level1.children?.[0].payload?.fold, 'level 1: A').toBe(1);
    // B (depth 1) leaf → no fold applied (stays 0 because payload existed)
    expect.soft(level1.children?.[1].payload?.fold, 'level 1: B').toBe(0);

    // Level 2 leaves deeper nodes expanded but folds the first node above them.
    const level2 = makeTree();
    const returned = applyFoldLevel(level2, 2);
    // returns the root for chaining
    expect.soft(returned, 'level 2: chaining').toBe(level2);
    // depth 0,1 → expanded
    expect.soft(level2.payload?.fold, 'level 2: root').toBe(0);
    expect.soft(level2.children?.[0].payload?.fold, 'level 2: A').toBe(0);
    // A1 (depth 2) has a child → folded
    expect.soft(level2.children?.[0].children?.[0].payload?.fold, 'level 2: A1').toBe(1);
    // A2 (depth 2) leaf → stays expanded
    expect.soft(level2.children?.[0].children?.[1].payload?.fold, 'level 2: A2').toBe(0);
  });

  it('never folds leaf nodes regardless of their depth', () => {
    const root: MindmapNode = {
      depth: 0,
      payload: {},
      children: [
        { depth: 1, payload: {} },
        { depth: 1, payload: {} },
      ],
    };
    applyFoldLevel(root, 1);
    expect(root.children?.[0].payload?.fold).toBe(0);
    expect(root.children?.[1].payload?.fold).toBe(0);
  });

  it('creates a payload object on nodes that lack one before folding', () => {
    const root: MindmapNode = {
      depth: 0,
      children: [{ depth: 1, children: [{ depth: 2 }] }],
    };
    applyFoldLevel(root, 1);
    expect(root.children?.[0].payload).toBeDefined();
    expect(root.children?.[0].payload?.fold).toBe(1);
  });
});
