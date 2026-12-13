import { describe, it, expect, vi } from 'vitest';
import { cancelPendingStreams } from '$lib/components/ai-talk/cleanup';

describe('cancelPendingStreams', () => {
  it('cancels every non-null id exactly once, in order, skipping null and undefined', () => {
    for (const [ids, expected] of [
      [['stream-a', 'stream-b'], ['stream-a', 'stream-b']],
      [[null, undefined, 'only-real-one'], ['only-real-one']],
      // a no-op when every id is null/undefined
      [[null, undefined], []],
    ] as Array<[Array<string | null | undefined>, string[]]>) {
      const cancel = vi.fn().mockResolvedValue(undefined);
      cancelPendingStreams(ids, cancel);
      expect.soft(cancel.mock.calls, JSON.stringify(ids)).toEqual(expected.map((id) => [id]));
    }
  });

  it('does not throw when the cancel helper rejects', async () => {
    // Synchronous call must return before the rejection propagates; any
    // unhandled rejection would be caught by the helper's internal .catch.
    const cancel = vi.fn().mockRejectedValue(new Error('ipc gone'));
    expect(() => cancelPendingStreams(['a', 'b'], cancel)).not.toThrow();
    // Flush microtasks so the rejection-swallowing .catch runs without
    // triggering an unhandledrejection in the test harness.
    await Promise.resolve();
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('calls cancel synchronously for each id (does not await between them)', () => {
    // Regression guard: if one stream's cancel hangs, the other must still
    // be issued. Using a never-resolving promise for the first id must not
    // block the second call.
    const never = new Promise<void>(() => {});
    const cancel = vi
      .fn<(id: string) => Promise<unknown>>()
      .mockImplementationOnce(() => never)
      .mockResolvedValue(undefined);
    cancelPendingStreams(['hangs', 'quick'], cancel);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenNthCalledWith(1, 'hangs');
    expect(cancel).toHaveBeenNthCalledWith(2, 'quick');
  });
});
