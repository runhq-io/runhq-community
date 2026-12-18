import { describe, expect, it } from 'vitest';
import type { ClaudeAccountView, ClaudeAccountsSnapshot } from '@runhq/server-protocol';
import { allAtLimit, meterTone, planLabel, timeSince, timeUntil } from './claudeAccountsView';

const NOW = Date.parse('2026-10-24T08:00:00Z');

function account(over: Partial<ClaudeAccountView>): ClaudeAccountView {
  return {
    id: 'acct_0000000000000000',
    email: 'a@example.com',
    displayName: null,
    organizationName: null,
    subscriptionType: 'max',
    rateLimitTier: 'default_claude_max_20x',
    active: false,
    health: 'ok',
    healthDetail: null,
    windows: [],
    usageReadAt: null,
    addedAt: '2026-10-01T00:00:00Z',
    ...over,
  };
}

const snapshot = (accounts: ClaudeAccountView[], thresholdPercent = 99): ClaudeAccountsSnapshot => ({
  accounts,
  settings: { autoSwitch: true, thresholdPercent },
  lastSwitch: null,
  add: { phase: 'idle' },
  liveUnmanaged: null,
});

describe('planLabel', () => {
  it('names the plan with its usage multiple', () => {
    expect(planLabel({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' })).toBe('Max 20x');
    expect(planLabel({ subscriptionType: 'max', rateLimitTier: 'default_claude_max_5x' })).toBe('Max 5x');
    expect(planLabel({ subscriptionType: 'pro', rateLimitTier: 'default_claude_pro' })).toBe('Pro');
    expect(planLabel({ subscriptionType: null, rateLimitTier: null })).toBeNull();
  });
});

describe('timeUntil / timeSince', () => {
  it('says how long until a limit resets, in at most two units', () => {
    expect(timeUntil('2026-10-26T22:59:59Z', NOW)).toBe('2d 14h');
    expect(timeUntil('2026-10-24T10:50:00Z', NOW)).toBe('2h 50m');
    expect(timeUntil('2026-10-24T08:08:30Z', NOW)).toBe('8m');
    expect(timeUntil('2026-10-24T07:00:00Z', NOW)).toBe('now');
    expect(timeUntil(null, NOW)).toBeNull();
  });

  it('says how long ago something happened', () => {
    expect(timeSince('2026-10-24T05:00:00Z', NOW)).toBe('3h ago');
    expect(timeSince('2026-10-24T07:59:30Z', NOW)).toBe('just now');
  });
});

describe('meterTone', () => {
  it('reads the threshold as the limit', () => {
    expect(meterTone(99, 99)).toBe('limit');
    expect(meterTone(85, 99)).toBe('high');
    expect(meterTone(40, 99)).toBe('ok');
    expect(meterTone(72, 80)).toBe('high');
  });
});

describe('allAtLimit', () => {
  const at = (session: number, weekly: number, weeklyReset = '2026-10-26T23:00:00Z') => [
    { kind: 'session' as const, label: 'Session', percent: session, resetsAt: '2026-10-24T10:00:00Z' },
    { kind: 'weekly' as const, label: 'Weekly', percent: weekly, resetsAt: weeklyReset },
  ];

  it('is null while some account has headroom', () => {
    expect(allAtLimit(snapshot([account({ active: true, windows: at(10, 99) }), account({ windows: at(10, 50) })]), NOW)).toBeNull();
  });

  it('names the soonest moment an account frees up', () => {
    const result = allAtLimit(snapshot([
      account({ active: true, windows: at(10, 100, '2026-10-26T23:00:00Z') }),
      account({ windows: at(100, 100, '2026-10-25T05:00:00Z') }), // frees when BOTH reset: the later one
    ]), NOW);
    expect(result).toEqual({ nextReset: '2026-10-25T05:00:00.000Z' });
  });

  it('ignores accounts that need a sign-in', () => {
    expect(allAtLimit(snapshot([account({ active: true, windows: at(100, 10) }), account({ health: 'needs_sign_in', windows: at(0, 0) })]), NOW)).toEqual({
      nextReset: '2026-10-24T10:00:00.000Z',
    });
  });
});
