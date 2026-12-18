import { describe, expect, it } from 'vitest';
import type { ClaudeAccountView, ClaudeAccountsSnapshot } from '@runhq/server-protocol';
import { accountWithRoom, runhqPoolOffer, usageLimitAdvice } from './usageLimit';

const SESSION = { rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-24T10:00:00Z' };

function account(id: string, email: string, over: Partial<ClaudeAccountView> = {}): ClaudeAccountView {
  return {
    id, email, displayName: null, organizationName: null, subscriptionType: 'max', rateLimitTier: null,
    active: false, health: 'ok', healthDetail: null, usageReadAt: null, addedAt: '2026-10-01T00:00:00Z',
    windows: [{ kind: 'weekly', label: 'Weekly', percent: 40, resetsAt: null }],
    ...over,
  };
}
const peak = (percent: number) => [{ kind: 'weekly' as const, label: 'Weekly', percent, resetsAt: null }];
const snapshot = (accounts: ClaudeAccountView[], autoSwitch = true): ClaudeAccountsSnapshot => ({
  accounts, settings: { autoSwitch, thresholdPercent: 99 }, lastSwitch: null, add: { phase: 'idle' }, liveUnmanaged: null,
});

describe('usageLimitAdvice', () => {
  const live = account('acct_a', 'a@example.com', { active: true, windows: peak(100) });

  it('says the pool is already moving when another account has room and auto-switch is on', () => {
    const advice = usageLimitAdvice(SESSION, { kind: 'ready', snapshot: snapshot([live, account('acct_b', 'b@example.com', { windows: peak(70) }), account('acct_c', 'c@example.com', { windows: peak(20) })]) });
    expect(advice).toMatchObject({ headline: 'Session limit reached', account: 'a@example.com', action: { kind: 'switching', account: { id: 'acct_c' } } });
  });

  it('offers the switch when auto-switch is off', () => {
    const advice = usageLimitAdvice(SESSION, { kind: 'ready', snapshot: snapshot([live, account('acct_b', 'b@example.com')], false) });
    expect(advice.action).toMatchObject({ kind: 'switch', account: { id: 'acct_b' } });
  });

  it('offers adding an account when none has room — and says when all are spent', () => {
    expect(usageLimitAdvice(SESSION, { kind: 'ready', snapshot: snapshot([live]) })).toMatchObject({ action: { kind: 'add' }, allAtLimit: false });
    expect(usageLimitAdvice(SESSION, { kind: 'ready', snapshot: snapshot([live, account('acct_b', 'b@example.com', { windows: peak(99) })]) })).toMatchObject({ action: { kind: 'add' }, allAtLimit: true });
  });

  it('points someone who cannot manage accounts to an admin', () => {
    expect(usageLimitAdvice(SESSION, { kind: 'forbidden' }).action).toEqual({ kind: 'ask_admin' });
  });

  it('never offers an account that needs a sign-in', () => {
    expect(accountWithRoom(snapshot([live, account('acct_b', 'b@example.com', { health: 'needs_sign_in', windows: [] })]))).toBeNull();
  });
});

describe('runhqPoolOffer', () => {
  const withPool = (runhq: ClaudeAccountsSnapshot['runhq']) => ({ ...snapshot([]), runhq });
  it('adds it the first time, uses it when it was set aside', () => {
    expect(runhqPoolOffer(withPool({ added: false, live: false, available: null, nextAvailableAt: null, declined: false }))).toBe('add');
    expect(runhqPoolOffer(withPool({ added: true, live: false, available: true, nextAvailableAt: null, declined: false }))).toBe('use');
  });
  it('offers nothing when it is off here, already live, or out of room', () => {
    expect(runhqPoolOffer(withPool(null))).toBeNull();
    expect(runhqPoolOffer(snapshot([]))).toBeNull();
    expect(runhqPoolOffer(withPool({ added: true, live: true, available: true, nextAvailableAt: null, declined: false }))).toBeNull();
    expect(runhqPoolOffer(withPool({ added: true, live: false, available: false, nextAvailableAt: null, declined: false }))).toBeNull();
  });
});
