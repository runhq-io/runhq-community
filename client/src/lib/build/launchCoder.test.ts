import { describe, expect, it, vi } from 'vitest';
import type { ClaudeAccountsSnapshot, RunhqInferenceView } from '@runhq/server-protocol';
import { uniformAvailability, type CoderAvailability } from './coderAvailability';
import { poolIsTakeable, resolveLaunchCoder, type LaunchCoderDeps } from './launchCoder';

const pool = (over: Partial<RunhqInferenceView> = {}): RunhqInferenceView => ({ added: false, live: false, available: true, nextAvailableAt: null, declined: false, ...over });
const accounts = (runhq: RunhqInferenceView | null): ClaudeAccountsSnapshot => ({
  accounts: [], settings: { autoSwitch: true, thresholdPercent: 99 }, lastSwitch: null, add: { phase: 'idle' }, liveUnmanaged: 'none', runhq,
});
const signedIn = (claude: CoderAvailability['claude-code'], codex: CoderAvailability['codex']): CoderAvailability => ({ 'claude-code': claude, codex });

function deps(reads: CoderAvailability[], runhq: RunhqInferenceView | null, opts: { addFails?: boolean; accountsFail?: boolean } = {}) {
  const queue = [...reads];
  return {
    readAvailability: vi.fn(async () => queue.shift() ?? reads[reads.length - 1]),
    readAccounts: vi.fn(async () => {
      if (opts.accountsFail) throw Object.assign(new Error('Permission denied'), { status: 403 });
      return accounts(runhq);
    }),
    addRunhqPool: vi.fn(async () => {
      if (opts.addFails) throw new Error('RunHQ refused');
    }),
  } satisfies LaunchCoderDeps;
}

describe('resolveLaunchCoder', () => {
  it('keeps the chosen coder when it is signed in, without asking about the pool', async () => {
    const d = deps([signedIn('signed-in', 'signed-out')], pool());
    expect(await resolveLaunchCoder('claude-code', d)).toBe('claude-code');
    expect(d.readAccounts).not.toHaveBeenCalled();
  });

  it('moves to the coder that is signed in', async () => {
    const d = deps([signedIn('signed-out', 'signed-in')], pool());
    expect(await resolveLaunchCoder('claude-code', d)).toBe('codex');
    expect(d.addRunhqPool).not.toHaveBeenCalled();
  });

  it('nothing signed in: takes the RunHQ pool and launches Claude Code on it', async () => {
    const d = deps([signedIn('signed-out', 'signed-out'), signedIn('signed-in', 'signed-out')], pool());
    expect(await resolveLaunchCoder('codex', d)).toBe('claude-code');
    expect(d.addRunhqPool).toHaveBeenCalledTimes(1);
  });

  it('leaves a pool someone took off, set aside, or that has no room', async () => {
    for (const runhq of [pool({ declined: true }), pool({ added: true }), pool({ available: false }), null]) {
      const d = deps([uniformAvailability('signed-out')], runhq);
      expect(await resolveLaunchCoder('claude-code', d)).toBe('claude-code');
      expect(d.addRunhqPool).not.toHaveBeenCalled();
    }
  });

  it('a refused read or add still launches on the chosen coder', async () => {
    expect(await resolveLaunchCoder('claude-code', deps([uniformAvailability('signed-out')], pool(), { accountsFail: true }))).toBe('claude-code');
    expect(await resolveLaunchCoder('codex', deps([uniformAvailability('signed-out')], pool(), { addFails: true }))).toBe('codex');
  });

  it('an unreadable sign-in is not taken as signed out', async () => {
    const d = deps([uniformAvailability('unknown')], pool());
    expect(await resolveLaunchCoder('claude-code', d)).toBe('claude-code');
    expect(d.readAccounts).not.toHaveBeenCalled();
  });
});

describe('poolIsTakeable', () => {
  it('only an unadded, undeclined pool with room', () => {
    expect(poolIsTakeable(pool())).toBe(true);
    expect(poolIsTakeable(pool({ available: null }))).toBe(true);
    expect(poolIsTakeable(undefined)).toBe(false);
  });
});
