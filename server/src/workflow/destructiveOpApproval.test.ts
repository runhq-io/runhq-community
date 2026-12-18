import { describe, it, expect, vi } from 'vitest';
import { PendingApprovalStore } from './destructiveOpApproval.js';

describe('PendingApprovalStore', () => {
  it('issues a token and resolves on approve', async () => {
    const s = new PendingApprovalStore();
    const { token, decision } = s.issue('job_1', { scopeHash: 'abc' });
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(8);
    setTimeout(() => s.resolve(token, 'approve'), 5);
    expect(await decision).toEqual({ decision: 'approve' });
  });
  it('resolves on reject with reason', async () => {
    const s = new PendingApprovalStore();
    const { token, decision } = s.issue('job_1', { scopeHash: 'abc' });
    setTimeout(() => s.resolve(token, 'reject', 'use X instead'), 5);
    expect(await decision).toEqual({ decision: 'reject', reason: 'use X instead' });
  });
  it('resolve() on unknown token returns false', () => {
    const s = new PendingApprovalStore();
    expect(s.resolve('nope', 'approve')).toBe(false);
  });
  it('one-shot: second resolve on same token returns false', async () => {
    const s = new PendingApprovalStore();
    const { token, decision } = s.issue('j', { scopeHash: 'h' });
    expect(s.resolve(token, 'approve')).toBe(true);
    await decision;
    expect(s.resolve(token, 'approve')).toBe(false);
  });
  it('auto-rejects with reason "timeout" after the timeout', async () => {
    vi.useFakeTimers();
    const s = new PendingApprovalStore({ timeoutMs: 1000 });
    const { token, decision } = s.issue('j', { scopeHash: 'h' });
    vi.advanceTimersByTime(1001);
    const r = await decision;
    expect(r).toEqual({ decision: 'reject', reason: 'timeout' });
    expect(s.resolve(token, 'approve')).toBe(false);
    vi.useRealTimers();
  });
});
