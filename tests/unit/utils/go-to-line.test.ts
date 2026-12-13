import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { promptGoToLine } from '$lib/utils/go-to-line';

/**
 * [precision] go-to-line — tiny browser prompt wrapper that jumps to a
 * 1-based line. Covers the three "skip" paths (cancel, empty, non-positive)
 * and the happy-path jump.
 */

const originalPrompt = globalThis.prompt;
let promptFn: ReturnType<typeof vi.fn>;

beforeEach(() => {
  promptFn = vi.fn();
  globalThis.prompt = promptFn as unknown as typeof globalThis.prompt;
});

afterEach(() => {
  globalThis.prompt = originalPrompt;
});

describe('[precision] promptGoToLine', () => {
  it('jumps to the parsed line (parseInt semantics for mixed input)', () => {
    for (const [input, line] of [
      ['42', 42],
      // leading numeric part of mixed input is used
      ['12abc', 12],
    ] as const) {
      promptFn.mockReturnValue(input);
      const jump = vi.fn();
      promptGoToLine('Go to line:', jump);
      expect.soft(jump, input).toHaveBeenCalledWith(line);
    }
  });

  it('skips on cancel, empty, non-numeric, zero, or negative input', () => {
    for (const input of [null, '', 'abc', '0', '-3']) {
      promptFn.mockReturnValue(input);
      const jump = vi.fn();
      promptGoToLine('Go to line:', jump);
      expect.soft(jump, JSON.stringify(input)).not.toHaveBeenCalled();
    }
  });

  it('passes the prompt label through to window.prompt', () => {
    promptFn.mockReturnValue('1');
    promptGoToLine('Enter a line number:', vi.fn());
    expect(promptFn).toHaveBeenCalledWith('Enter a line number:');
  });
});
