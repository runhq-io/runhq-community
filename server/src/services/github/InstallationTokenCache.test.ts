import { describe, it, expect, vi } from 'vitest';
import {
  InstallationTokenCache, TOKEN_SETTLE_MS, TOKEN_REFRESH_AFTER_MS, TOKEN_EXPIRY_MARGIN_MS,
} from './InstallationTokenCache.js';

const HOUR = 60 * 60_000;

function harness() {
  let t = 1_000_000;
  let n = 0;
  /** Queued mint outcomes; empty = a fresh token valid for an hour. */
  const outcomes: Array<{ status: number; code?: string } | { expiresIn: number }> = [];
  const sleeps: number[] = [];
  let release: (() => void) | null = null;
  let holdSleeps = false;
  const mint = vi.fn(async () => {
    const next = outcomes.shift();
    if (next && 'status' in next) throw Object.assign(new Error(`broker ${next.status}`), { status: next.status, code: next.code });
    n++;
    return { token: `tok_${n}`, expiresAt: new Date(t + (next && 'expiresIn' in next ? next.expiresIn : HOUR)).toISOString() };
  });
  const sleep = vi.fn(async (ms: number) => {
    sleeps.push(ms);
    if (holdSleeps) await new Promise<void>((resolve) => { release = resolve; });
    t += ms;
  });
  const cache = new InstallationTokenCache({ mint, now: () => t, sleep });
  return {
    cache, mint, outcomes, sleeps,
    advance: (ms: number) => { t += ms; },
    hold: () => { holdSleeps = true; },
    releaseSettle: () => { holdSleeps = false; release?.(); },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('InstallationTokenCache', () => {
  it('never hands out a brand-new token: the first one is returned only after it settled', async () => {
    const h = harness();
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1');
    expect(h.sleeps).toEqual([TOKEN_SETTLE_MS]);
  });

  it('hands the settled token to every later git command, without minting or waiting again', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.advance(60_000);
    expect((await h.cache.get(5, 'Octo', 'App')).token).toBe('tok_1');
    expect(h.mint).toHaveBeenCalledTimes(1);
    expect(h.sleeps).toHaveLength(1);
  });

  it('keys tokens by installation and repo', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    expect((await h.cache.get(5, 'octo', 'other')).token).toBe('tok_2');
    expect((await h.cache.get(6, 'octo', 'app')).token).toBe('tok_3');
  });

  it('concurrent git commands share one mint', async () => {
    const h = harness();
    const all = await Promise.all([1, 2, 3].map(() => h.cache.get(5, 'octo', 'app')));
    expect(all.map((x) => x.token)).toEqual(['tok_1', 'tok_1', 'tok_1']);
    expect(h.mint).toHaveBeenCalledTimes(1);
  });

  it('once due, replaces the token in the background — the old one is handed out until the new one settled', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.advance(TOKEN_REFRESH_AFTER_MS);
    h.hold();
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1'); // no wait for the caller
    await flush();
    expect(h.mint).toHaveBeenCalledTimes(2);
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1'); // tok_2 still settling
    h.releaseSettle();
    await flush();
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_2');
    expect(h.mint).toHaveBeenCalledTimes(2);
  });

  it('a refresh that merely failed (5xx) keeps the old token in use', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.advance(TOKEN_REFRESH_AFTER_MS);
    h.outcomes.push({ status: 502 });
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1');
    await flush();
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1');
  });

  it('a refresh the broker refused (grant gone) drops the old token too', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.advance(TOKEN_REFRESH_AFTER_MS);
    h.outcomes.push({ status: 403 }, { status: 403 });
    await h.cache.get(5, 'octo', 'app'); // still the old one; the refresh is refused behind it
    await flush();
    await expect(h.cache.get(5, 'octo', 'app')).rejects.toMatchObject({ status: 403 });
  });

  it('a refresh failing with an unclassified 500 drops the old token (an older API answers GitHub\'s refusal so)', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.advance(TOKEN_REFRESH_AFTER_MS);
    h.outcomes.push({ status: 500 }, { status: 500 });
    await h.cache.get(5, 'octo', 'app');
    await flush();
    await expect(h.cache.get(5, 'octo', 'app')).rejects.toMatchObject({ status: 500 });
  });

  // The cloud API says GitHub is down as `500 github_unavailable` (a 502's body
  // never crosses its edge); a bare 503/504 is the edge's own, or an older API.
  it('a refresh that failed on the network, with github_unavailable, or with a bare 503/504 keeps the old token', async () => {
    for (const outcome of [{ status: 500, code: 'github_unavailable' }, { status: 503 }, { status: 504 }, { status: undefined }]) {
      const h = harness();
      await h.cache.get(5, 'octo', 'app');
      h.advance(TOKEN_REFRESH_AFTER_MS);
      h.outcomes.push(outcome as { status: number; code?: string });
      await h.cache.get(5, 'octo', 'app');
      await flush();
      expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1');
    }
  });

  it('a token near its expiry is not handed out: the caller waits for a new, settled one', async () => {
    const h = harness();
    h.outcomes.push({ expiresIn: TOKEN_EXPIRY_MARGIN_MS + 60_000 });
    await h.cache.get(5, 'octo', 'app');
    h.advance(60_000);
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_2');
    expect(h.sleeps).toEqual([TOKEN_SETTLE_MS, TOKEN_SETTLE_MS]);
  });

  it('forget drops the token at once, and a mint in flight then is never kept', async () => {
    const h = harness();
    await h.cache.get(5, 'octo', 'app');
    h.cache.forget(5, 'octo', 'app');
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_2');

    h.hold();
    const inFlight = h.cache.get(5, 'octo', 'other');
    await flush();
    h.cache.forget(5, 'octo', 'other');
    h.releaseSettle();
    expect((await inFlight).token).toBe('tok_3'); // its own caller still gets it
    expect((await h.cache.get(5, 'octo', 'other')).token).toBe('tok_4'); // but it was not kept
  });

  it('a failed first mint reaches the caller, and the next command tries again', async () => {
    const h = harness();
    h.outcomes.push({ status: 502 });
    await expect(h.cache.get(5, 'octo', 'app')).rejects.toMatchObject({ status: 502 });
    expect((await h.cache.get(5, 'octo', 'app')).token).toBe('tok_1');
  });
});
