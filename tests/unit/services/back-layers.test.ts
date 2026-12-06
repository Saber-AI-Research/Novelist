import { afterEach, describe, expect, it } from 'vitest';
import { dismissTopBackLayer, registerBackLayer } from '$lib/services/back-layers';

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).forEach(dispose => dispose()); });

describe('[regression] transient navigation layers', () => {
  it('keeps a confirmation above a parent that finishes loading later', () => {
    const closed: string[] = [];
    const confirmation = registerBackLayer(() => { closed.push('confirmation'); confirmation(); }, 3000);
    const parent = registerBackLayer(() => { closed.push('parent'); parent(); }, 2000);
    cleanup.push(confirmation, parent);
    dismissTopBackLayer();
    expect(closed).toEqual(['confirmation']);
    dismissTopBackLayer();
    expect(closed).toEqual(['confirmation', 'parent']);
  });

  it('dismisses only the most recently opened layer', () => {
    const closed: string[] = [];
    const first = registerBackLayer(() => { closed.push('menu'); first(); });
    const second = registerBackLayer(() => { closed.push('dialog'); second(); });
    cleanup.push(first, second);
    expect(dismissTopBackLayer()).toBe(true);
    expect(closed).toEqual(['dialog']);
    expect(dismissTopBackLayer()).toBe(true);
    expect(closed).toEqual(['dialog', 'menu']);
    expect(dismissTopBackLayer()).toBe(false);
  });

  it('keeps the active dialog when an older component unmounts, including repeated cleanup', () => {
    const closed: string[] = [];
    const old = registerBackLayer(() => closed.push('old'));
    const current = registerBackLayer(() => closed.push('current'));
    cleanup.push(old, current);
    old(); old();
    expect(dismissTopBackLayer()).toBe(true);
    expect(closed).toEqual(['current']);
    current();
    expect(dismissTopBackLayer()).toBe(false);
  });
});
