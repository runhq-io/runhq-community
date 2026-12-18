import { describe, it, expect } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { FOLLOWUP_IDLE_SETTLE_MS, isJobAtRestForFollowup } from './githubJobFollowup.js';

const NOW = 10_000_000;
const job = (over: Partial<Job>) => ({ id: 'j1', status: 'completed', closedAt: null, readyHeadSha: null, ...over }) as Job;

describe('isJobAtRestForFollowup — may an automatic follow-up drive this job?', () => {
  it('a completed job is at rest', () => {
    expect(isJobAtRestForFollowup(job({ status: 'completed' }), NOW)).toBe(true);
  });

  // A finished job settles to idle (opened, 24h sweep, restart) — it used to
  // read as "already driving" for good, so its conflicts were never resolved.
  it('a job that settled to idle is at rest', () => {
    expect(isJobAtRestForFollowup(job({ status: 'idle', closedAt: NOW - FOLLOWUP_IDLE_SETTLE_MS }), NOW)).toBe(true);
  });

  // The monitor drops a just-dispatched job (working, no output yet) to idle
  // with a fresh anchor — driving it again would double the work order.
  it('a job idle for seconds is a dispatch still starting, not at rest', () => {
    expect(isJobAtRestForFollowup(job({ status: 'idle', closedAt: NOW - 5_000 }), NOW)).toBe(false);
    expect(isJobAtRestForFollowup(job({ status: 'idle', closedAt: null }), NOW)).toBe(false);
  });

  it('a coder classified needs_help after declaring its work ready, and not mid-turn, is at rest', () => {
    expect(isJobAtRestForFollowup(job({ status: 'needs_help', readyHeadSha: 'abc' }), NOW, () => null)).toBe(true);
  });

  it('needs_help without a declaration, or with the coder mid-turn, is not', () => {
    expect(isJobAtRestForFollowup(job({ status: 'needs_help' }), NOW, () => null)).toBe(false);
    expect(isJobAtRestForFollowup(job({ status: 'needs_help', readyHeadSha: 'abc' }), NOW, () => 'the coder is waiting on a question it asked')).toBe(false);
    expect(isJobAtRestForFollowup(job({ status: 'needs_help', readyHeadSha: 'abc' }), NOW)).toBe(false);
  });

  it('working, running, queued and closing are never at rest', () => {
    for (const status of ['working', 'running', 'queued', 'closing'] as const) {
      expect(isJobAtRestForFollowup(job({ status, readyHeadSha: 'abc', closedAt: 0 }), NOW, () => null)).toBe(false);
    }
  });
});
