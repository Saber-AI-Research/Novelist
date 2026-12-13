/**
 * Pure presentation decisions for the Sync settings surfaces. No IPC, no
 * reactive state; components pass in what they already hold.
 */

import type { AccountView } from '$lib/services/account-sync';

/**
 * Account-sync states the controller only reaches after a recovery key is held
 * on this device (loaded from the native store at init, or just unlocked).
 * 'locked' means no key; 'signed_out' has no account; 'error' is ambiguous,
 * so it keeps the explicit entry form.
 */
const KEY_HELD_STATES: ReadonlySet<AccountView['state']> = new Set(['disabled', 'ready', 'pending', 'preview']);

/** True when the account has a usable recovery key and no entry is needed. */
export function recoveryKeyAvailable(view: Pick<AccountView, 'account' | 'state'>): boolean {
  return !!view.account && KEY_HELD_STATES.has(view.state);
}

