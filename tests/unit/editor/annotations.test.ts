import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { remoteChangeAnnotation } from '$lib/editor/annotations';

describe('[contract] remoteChangeAnnotation', () => {
  it('round-trips a boolean payload through a transaction', () => {
    const state = EditorState.create({ doc: 'abc' });
    const tr = state.update({
      annotations: remoteChangeAnnotation.of(true),
    });
    expect(tr.annotation(remoteChangeAnnotation)).toBe(true);
  });
});
