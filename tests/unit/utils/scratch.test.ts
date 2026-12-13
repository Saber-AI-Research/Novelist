import { describe, it, expect } from 'vitest';
import { isScratchFile, nextScratchDisplayName } from '$lib/utils/scratch';

describe('isScratchFile', () => {
  it('recognises scratch files by basename on POSIX and Windows paths', () => {
    for (const path of [
      '/tmp/novelist_scratch_1234567890.md',
      '/Users/test/novelist_scratch_0.md',
      'novelist_scratch_999.md',
      '/path/to/novelist_scratch_42.md',
      'C:\\Users\\作者\\AppData\\Local\\novelist\\novelist_scratch_1700000000000.md',
    ]) {
      expect.soft(isScratchFile(path), path).toBe(true);
    }
  });

  it('rejects regular files, look-alike names, scratch-named parents, and empty input', () => {
    for (const path of [
      // regular markdown files
      '/Users/test/chapter1.md',
      '/tmp/notes.md',
      'C:\\Users\\作者\\Documents\\chapter1.md',
      // similar but wrong names
      '/tmp/novelist_scratch_.md',
      '/tmp/novelist_scratch_abc.md',
      '/tmp/novelist_scratch_123.txt',
      '/tmp/scratch_123.md',
      // only the filename is checked, not parent directories
      '/novelist_scratch_fake/chapter1.md',
      '',
    ]) {
      expect.soft(isScratchFile(path), JSON.stringify(path)).toBe(false);
    }
  });
});

describe('nextScratchDisplayName', () => {
  it('returns incrementing names', () => {
    // Note: This relies on module-level counter state.
    // The first call in this test module gets whatever the counter is at.
    const name1 = nextScratchDisplayName();
    const name2 = nextScratchDisplayName();
    const name3 = nextScratchDisplayName();

    // Each call should produce a unique name
    expect(name1).not.toBe(name2);
    expect(name2).not.toBe(name3);
  });

  it('names contain "Untitled"', () => {
    const name = nextScratchDisplayName();
    expect(name).toContain('Untitled');
  });
});
