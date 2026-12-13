import { describe, expect, it } from 'vitest';
import type { AccountView } from '$lib/services/account-sync';
import { recoveryKeyAvailable } from '$lib/utils/sync-presentation';

const account = { device_id: 'device-1' } as unknown as NonNullable<AccountView['account']>;

describe('[precision][regression] recoveryKeyAvailable', () => {
  it('treats states reached only with a held key as available (no key entry needed)', () => {
    for (const state of ['disabled', 'ready', 'pending', 'preview'] as const) {
      expect(recoveryKeyAvailable({ account, state })).toBe(true);
    }
  });

  it('keeps explicit key entry when locked, errored, or signed out', () => {
    for (const state of ['locked', 'error', 'signed_out'] as const) {
      expect(recoveryKeyAvailable({ account, state })).toBe(false);
    }
  });

  it('never reports a key without an account', () => {
    expect(recoveryKeyAvailable({ account: null, state: 'disabled' })).toBe(false);
  });
});

