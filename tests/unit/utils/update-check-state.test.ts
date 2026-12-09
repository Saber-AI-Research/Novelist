import { describe, it, expect } from 'vitest';
import {
  initialUpdateCheckState,
  evaluateEligibility,
  startCheck,
  applyEvent,
  isSilentPhase,
  completeFromResult,
  type UpdateCheckState,
  type EligibilityContext,
  type UpdateRequestToken,
} from '$lib/utils/update-check-state';

/**
 * Pure update-check state machine tests. Task 22 will wire this reducer
 * into both App.svelte's startup task and the palette's "Check for
 * updates" command; every branch is exercised here because the reducer
 * is pure (no localStorage, no Tauri plugin, no updaterState store).
 */

const CTX_ELIGIBLE: EligibilityContext = { portable: false };
const CTX_PORTABLE: EligibilityContext = { portable: true };

function driveAvailable(
  start: UpdateCheckState,
  version = '0.4.0',
  notes: string | null = 'release notes',
): { state: UpdateCheckState; token: UpdateRequestToken } {
  const { state: s1, token } = startCheck(start);
  const s2 = applyEvent(s1, { type: 'completeAvailable', token, version, notes });
  return { state: s2, token };
}

describe('[precision] initialUpdateCheckState', () => {
  it('starts idle and frozen with no token, no version, no error', () => {
    const s = initialUpdateCheckState();
    expect(s).toEqual({
      phase: 'idle',
      token: null,
      version: null,
      notes: null,
      error: null,
      nextTokenId: 1,
    });
    // frozen so reducer callers cannot mutate it
    expect(Object.isFrozen(s)).toBe(true);
  });
});

describe('[precision] evaluateEligibility', () => {
  it('returns proceed in non-portable mode from idle and terminal outcomes', () => {
    const { state: checking, token } = startCheck(initialUpdateCheckState());
    for (const [label, state] of [
      ['fresh idle', initialUpdateCheckState()],
      ['after no-update', applyEvent(checking, { type: 'completeNoUpdate', token })],
      ['after available', driveAvailable(initialUpdateCheckState()).state],
    ] as const) {
      expect.soft(evaluateEligibility(state, CTX_ELIGIBLE), label).toEqual({ kind: 'proceed' });
    }
  });

  it('returns unsupported in portable mode, taking precedence over any TERMINAL phase', () => {
    const failed = applyEvent(startCheck(initialUpdateCheckState()).state, {
      type: 'fail',
      token: { id: 1 },
      error: 'network',
    });
    for (const [label, state] of [
      ['idle', initialUpdateCheckState()],
      ['failed', failed],
    ] as const) {
      expect.soft(evaluateEligibility(state, CTX_PORTABLE), label).toEqual({ kind: 'unsupported' });
    }
  });

  it('returns the same active token while in flight, even in portable mode', () => {
    const { state, token } = startCheck(initialUpdateCheckState());
    // concurrent checks collapse onto one token
    const first = evaluateEligibility(state, CTX_ELIGIBLE);
    const second = evaluateEligibility(state, CTX_ELIGIBLE);
    expect(first).toEqual({ kind: 'in-flight', token });
    expect(second).toEqual({ kind: 'in-flight', token });
    if (first.kind === 'in-flight' && second.kind === 'in-flight') {
      expect(first.token.id).toBe(second.token.id);
    }
    // in-flight takes precedence over portable (never orphans an already-started request)
    expect(evaluateEligibility(state, CTX_PORTABLE)).toEqual({ kind: 'in-flight', token });
  });
});

describe('[precision] startCheck', () => {
  it('allocates monotonic frozen tokens starting at id=1, including after terminal → retry', () => {
    const { state, token } = startCheck(initialUpdateCheckState());
    expect(token).toEqual({ id: 1 });
    expect(state.phase).toBe('checking');
    expect(state.token).toEqual({ id: 1 });
    expect(state.nextTokenId).toBe(2);
    expect(Object.isFrozen(state)).toBe(true);

    // successive starts increment the counter
    const done = applyEvent(state, { type: 'completeNoUpdate', token });
    const { state: s2, token: t2 } = startCheck(done);
    expect(t2.id).toBe(2);
    expect(s2.nextTokenId).toBe(3);

    // dedupe does not survive a real reset: retry → startCheck allocates the NEXT id
    const { state: r1, token: rt1 } = startCheck(initialUpdateCheckState());
    const idle = applyEvent(applyEvent(r1, { type: 'completeNoUpdate', token: rt1 }), { type: 'retry' });
    const { token: rt2 } = startCheck(idle);
    expect(rt2.id).toBe(2);
    expect(rt2.id).not.toBe(rt1.id);
  });

  it('clears any prior error, version, and notes when a new check begins', () => {
    const failed = applyEvent(startCheck(initialUpdateCheckState()).state, {
      type: 'fail',
      token: { id: 1 },
      error: 'oops',
    });
    const idle = applyEvent(failed, { type: 'retry' });
    const { state } = startCheck(idle);
    expect(state.phase).toBe('checking');
    expect(state.error).toBeNull();
    expect(state.version).toBeNull();
    expect(state.notes).toBeNull();
  });

  it('is idempotent while a check is in flight, and the original token still completes', () => {
    const { state: s1, token: t1 } = startCheck(initialUpdateCheckState());
    const { state: s2, token: t2 } = startCheck(s1);
    expect(s2).toBe(s1);
    expect(t2).toBe(t1);
    expect(s2.nextTokenId).toBe(s1.nextTokenId);
    const done = applyEvent(s2, {
      type: 'completeAvailable',
      token: t1,
      version: '0.4.0',
      notes: null,
    });
    expect(done.phase).toBe('available');
    expect(done.version).toBe('0.4.0');
  });
});

describe('[precision] applyEvent — completions', () => {
  it('transitions checking → each terminal phase with the token cleared', () => {
    type Completion =
      | { type: 'completeAvailable'; version: string; notes: string | null }
      | { type: 'completeNoUpdate' }
      | { type: 'completeSkipped'; version: string }
      | { type: 'fail'; error: string };
    const rows: Array<[string, Completion, Partial<UpdateCheckState>]> = [
      ['available', { type: 'completeAvailable', version: '0.4.0', notes: '- fix crash' },
        { phase: 'available', version: '0.4.0', notes: '- fix crash', token: null, error: null }],
      // release notes are optional
      ['available, notes=null', { type: 'completeAvailable', version: '0.4.0', notes: null }, { notes: null }],
      ['no-update', { type: 'completeNoUpdate' },
        { phase: 'no-update', version: null, notes: null, error: null }],
      // skipped retains the version but never notes
      ['skipped', { type: 'completeSkipped', version: '0.4.0' },
        { phase: 'skipped', version: '0.4.0', notes: null, error: null }],
      ['failed with the exact error', { type: 'fail', error: 'network timeout' },
        { phase: 'failed', error: 'network timeout', token: null, version: null, notes: null }],
      // an empty-string error is not collapsed to null
      ['failed with an empty error', { type: 'fail', error: '' }, { error: '' }],
    ];
    for (const [label, completion, expected] of rows) {
      const { state: checking, token } = startCheck(initialUpdateCheckState());
      expect.soft(applyEvent(checking, { ...completion, token }), label).toMatchObject(expected);
    }
  });

  it('ignores a stale token so an older request cannot overwrite newer state', () => {
    for (const type of ['completeAvailable', 'completeNoUpdate', 'completeSkipped', 'fail'] as const) {
      const { state: s1, token: staleToken } = startCheck(initialUpdateCheckState());
      const done = applyEvent(s1, { type: 'completeNoUpdate', token: staleToken });
      const { state: s2 } = startCheck(done);
      const event =
        type === 'completeAvailable' ? { type, token: staleToken, version: '0.9.9', notes: null }
        : type === 'completeSkipped' ? { type, token: staleToken, version: '9.9.9' }
        : type === 'fail' ? { type, token: staleToken, error: 'ghost error' }
        : { type, token: staleToken };
      expect.soft(applyEvent(s2, event), type).toBe(s2);
    }

    // the fresh token still resolves after the stale one was ignored
    const { state: s1, token: staleToken } = startCheck(initialUpdateCheckState());
    const { state: s2, token: freshToken } = startCheck(applyEvent(s1, { type: 'completeNoUpdate', token: staleToken }));
    const s3 = applyEvent(s2, { type: 'completeAvailable', token: staleToken, version: '0.9.9', notes: null });
    const s4 = applyEvent(s3, { type: 'completeAvailable', token: freshToken, version: '0.4.1', notes: null });
    expect(s4.phase).toBe('available');
    expect(s4.version).toBe('0.4.1');
  });

  it('is a no-op when phase is not checking', () => {
    const idle = initialUpdateCheckState();
    expect.soft(applyEvent(idle, {
      type: 'completeAvailable',
      token: { id: 42 },
      version: '9.9.9',
      notes: null,
    }), 'completeAvailable').toBe(idle);
    expect.soft(applyEvent(idle, { type: 'completeNoUpdate', token: { id: 1 } }), 'completeNoUpdate').toBe(idle);
  });
});

describe('[precision] applyEvent — markUnsupported', () => {
  it('transitions idle or failed → unsupported', () => {
    const { state: checking, token } = startCheck(initialUpdateCheckState());
    const failed = applyEvent(checking, { type: 'fail', token, error: 'x' });
    for (const [label, from, expected] of [
      ['idle', initialUpdateCheckState(), { phase: 'unsupported', token: null, version: null, error: null }],
      ['failed', failed, { phase: 'unsupported', error: null }],
    ] as const) {
      expect.soft(applyEvent(from, { type: 'markUnsupported' }), label).toMatchObject(expected);
    }
  });

  it('is a no-op when phase is checking so it never orphans an in-flight request', () => {
    const { state: checking } = startCheck(initialUpdateCheckState());
    const s = applyEvent(checking, { type: 'markUnsupported' });
    expect(s).toBe(checking);
  });
});

describe('[precision] applyEvent — retry', () => {
  it('resets every terminal phase → idle so a new check can proceed', () => {
    const { state: checking, token } = startCheck(initialUpdateCheckState());
    const failed = applyEvent(checking, { type: 'fail', token, error: 'boom' });
    const rows: Array<[string, UpdateCheckState, Partial<UpdateCheckState>]> = [
      ['failed', failed, { phase: 'idle', error: null, token: null, nextTokenId: failed.nextTokenId }],
      ['no-update', applyEvent(checking, { type: 'completeNoUpdate', token }), { phase: 'idle' }],
      ['skipped', applyEvent(checking, { type: 'completeSkipped', token, version: '0.4.0' }), { phase: 'idle', version: null }],
      ['available', driveAvailable(initialUpdateCheckState()).state, { phase: 'idle', version: null, notes: null }],
      ['unsupported', applyEvent(initialUpdateCheckState(), { type: 'markUnsupported' }), { phase: 'idle' }],
    ];
    for (const [label, from, expected] of rows) {
      expect.soft(applyEvent(from, { type: 'retry' }), label).toMatchObject(expected);
    }
  });

  it('is a no-op (returns identity) when already idle or a check is in flight', () => {
    const idle = initialUpdateCheckState();
    const s = applyEvent(idle, { type: 'retry' });
    expect.soft(s.phase, 'idle').toBe('idle');
    expect.soft(s, 'idle').toBe(idle);
    const { state: checking } = startCheck(initialUpdateCheckState());
    expect.soft(applyEvent(checking, { type: 'retry' }), 'checking').toBe(checking);
  });
});

describe('[precision] concurrent checks collapse to one logical token/result', () => {
  it('startup + manual overlap sees the same in-flight token; only one completion', () => {
    const initial = initialUpdateCheckState();
    const startupDecision = evaluateEligibility(initial, CTX_ELIGIBLE);
    expect(startupDecision).toEqual({ kind: 'proceed' });
    const { state: checking, token: startupToken } = startCheck(initial);
    expect(startupToken.id).toBe(1);
    const manualDecision = evaluateEligibility(checking, CTX_ELIGIBLE);
    expect(manualDecision).toEqual({ kind: 'in-flight', token: startupToken });
    const done = applyEvent(checking, {
      type: 'completeAvailable',
      token: startupToken,
      version: '0.4.0',
      notes: null,
    });
    expect(done.phase).toBe('available');
    expect(done.version).toBe('0.4.0');
  });

  it('a forged token that never came from startCheck cannot pollute state', () => {
    const { state: checking, token: t1 } = startCheck(initialUpdateCheckState());
    const forged: UpdateRequestToken = { id: t1.id + 100 };
    const s = applyEvent(checking, {
      type: 'completeAvailable',
      token: forged,
      version: '9.9.9',
      notes: null,
    });
    expect(s).toBe(checking);
  });
});

describe('[precision] silent outcomes never produce banner-eligible state', () => {
  it('portable path never enters available or failed', () => {
    const initial = initialUpdateCheckState();
    const decision = evaluateEligibility(initial, CTX_PORTABLE);
    expect(decision).toEqual({ kind: 'unsupported' });
    const unsupported = applyEvent(initial, { type: 'markUnsupported' });
    expect(unsupported.phase).toBe('unsupported');
    const idle = applyEvent(unsupported, { type: 'retry' });
    expect(evaluateEligibility(idle, CTX_PORTABLE)).toEqual({ kind: 'unsupported' });
  });

  it('skipped-version and no-update outcomes stay quiet', () => {
    const { state: checking, token } = startCheck(initialUpdateCheckState());
    const skipped = applyEvent(checking, { type: 'completeSkipped', token, version: '0.4.0' });
    expect.soft(skipped.phase).toBe('skipped');
    expect.soft(isSilentPhase(skipped.phase), 'skipped').toBe(true);
    const done = applyEvent(checking, { type: 'completeNoUpdate', token });
    expect.soft(isSilentPhase(done.phase), 'no-update').toBe(true);
  });
});

describe('[precision] isSilentPhase', () => {
  it('classifies each phase', () => {
    expect(isSilentPhase('idle')).toBe(true);
    expect(isSilentPhase('no-update')).toBe(true);
    expect(isSilentPhase('skipped')).toBe(true);
    expect(isSilentPhase('unsupported')).toBe(true);
    expect(isSilentPhase('available')).toBe(false);
    expect(isSilentPhase('failed')).toBe(false);
    expect(isSilentPhase('checking')).toBe(false);
  });
});

describe('[precision] completeFromResult', () => {
  const token: UpdateRequestToken = { id: 7 };

  it('maps updater results to events, skipping only on an exact version match and keeping notes verbatim', () => {
    for (const [label, result, skippedVersion, expected] of [
      ['no-update ignores skippedVersion', { available: false }, '0.4.0', { type: 'completeNoUpdate', token }],
      ['matching skipped version', { available: true, version: '0.4.0', notes: 'stuff' }, '0.4.0',
        { type: 'completeSkipped', token, version: '0.4.0' }],
      ['different skipped version', { available: true, version: '0.4.1', notes: 'stuff' }, '0.4.0',
        { type: 'completeAvailable', token, version: '0.4.1', notes: 'stuff' }],
      ['empty notes kept', { available: true, version: '0.4.0', notes: '' }, null,
        { type: 'completeAvailable', token, version: '0.4.0', notes: '' }],
      ['null notes kept', { available: true, version: '0.4.0', notes: null }, null,
        { type: 'completeAvailable', token, version: '0.4.0', notes: null }],
      // prefix/substring matches do not trigger a skip
      ['prefix is not a match', { available: true, version: '0.4.10', notes: null }, '0.4.1',
        { type: 'completeAvailable', token, version: '0.4.10', notes: null }],
      ['substring is not a match', { available: true, version: '0.4.0', notes: null }, '0.4.0-beta',
        { type: 'completeAvailable', token, version: '0.4.0', notes: null }],
    ] as const) {
      expect.soft(completeFromResult(result, skippedVersion, token), label).toEqual(expected);
    }
  });

  it('end-to-end: dispatching the mapped event through applyEvent yields the expected phase', () => {
    const { state: checking, token: t } = startCheck(initialUpdateCheckState());
    const availableEvt = completeFromResult(
      { available: true, version: '0.4.0', notes: 'notes' },
      null,
      t,
    );
    expect(applyEvent(checking, availableEvt).phase).toBe('available');

    const { state: checking2, token: t2 } = startCheck(applyEvent(applyEvent(checking, availableEvt), { type: 'retry' }));
    const skippedEvt = completeFromResult(
      { available: true, version: '0.4.0', notes: 'notes' },
      '0.4.0',
      t2,
    );
    expect(applyEvent(checking2, skippedEvt).phase).toBe('skipped');

    const { state: checking3, token: t3 } = startCheck(applyEvent(applyEvent(checking2, skippedEvt), { type: 'retry' }));
    const noUpdateEvt = completeFromResult({ available: false }, null, t3);
    expect(applyEvent(checking3, noUpdateEvt).phase).toBe('no-update');
  });
});
