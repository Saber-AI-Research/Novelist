import { describe, expect, it } from 'vitest';
import { formatLastSync } from '$lib/utils/last-sync';

describe('formatLastSync', () => {
  const now = new Date(2026, 10, 18, 15, 0);

  it('shows the clock time for today, adding the date for earlier days and the year for earlier years', () => {
    for (const [label, date, locale, expected] of [
      ['today', new Date(2026, 10, 18, 9, 5), 'en-GB', /^09:05$/],
      ['earlier day', new Date(2026, 10, 16, 8, 28), 'zh-CN', /11.16.*08:28/],
      ['earlier year', new Date(2025, 0, 2, 7, 0), 'zh-CN', /2025/],
    ] as const) {
      expect.soft(formatLastSync(date.toISOString(), locale, now), label).toMatch(expected);
    }
  });

  it('returns unparseable input unchanged', () => {
    expect(formatLastSync('not a date', 'en', now)).toBe('not a date');
  });
});
