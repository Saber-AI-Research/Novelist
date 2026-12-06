import { describe, expect, it } from 'vitest';
import { formatLastSync } from '$lib/utils/last-sync';

describe('formatLastSync', () => {
  const now = new Date(2026, 10, 18, 15, 0);

  it('shows only the clock time for today', () => {
    const iso = new Date(2026, 10, 18, 9, 5).toISOString();
    expect(formatLastSync(iso, 'en-GB', now)).toBe('09:05');
  });

  it('adds the date for earlier days and the year for earlier years', () => {
    expect(formatLastSync(new Date(2026, 10, 16, 8, 28).toISOString(), 'zh-CN', now)).toMatch(/11.16.*08:28/);
    expect(formatLastSync(new Date(2025, 0, 2, 7, 0).toISOString(), 'zh-CN', now)).toMatch(/2025/);
  });

  it('returns unparseable input unchanged', () => {
    expect(formatLastSync('not a date', 'en', now)).toBe('not a date');
  });
});
