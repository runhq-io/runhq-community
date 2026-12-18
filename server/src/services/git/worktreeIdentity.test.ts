/**
 * `jobsInWorktree` — which of a project's jobs record the given worktree.
 *
 * Identity is by realpath, and on a busy workspace each `realpath` can wait
 * behind other filesystem work in libuv's thread pool (measured live: p90
 * ~115ms). Resolved one after another, a project's few dozen live jobs made
 * End Session's worktree probe take seconds — past the dialog's deadline, so a
 * merged, clean worktree was reported as "couldn't be confirmed as safe to
 * delete". The target is resolved ONCE and the candidates concurrently.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import { jobsInWorktree } from './worktreeIdentity.js';

/** `/root/worktrees/*` is a symlinked alias of `/data/worktrees/*` (entrypoint.sh's layout). */
const REAL: Record<string, string> = {
  '/root/worktrees/a': '/data/worktrees/a',
  '/data/worktrees/a': '/data/worktrees/a',
  '/root/worktrees/b': '/data/worktrees/b',
};

afterEach(() => { vi.restoreAllMocks(); });

/** Stub realpath: each call settles on a later macrotask, counting calls and peak concurrency. */
function stubRealpath() {
  const calls: string[] = [];
  let inFlight = 0;
  let peak = 0;
  vi.spyOn(fs.promises, 'realpath').mockImplementation((async (p: fs.PathLike) => {
    const key = String(p);
    calls.push(key);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    const real = REAL[key];
    if (!real) throw Object.assign(new Error(`ENOENT: ${key}`), { code: 'ENOENT' });
    return real;
  }) as typeof fs.promises.realpath);
  return { calls, peak: () => peak };
}

describe('jobsInWorktree', () => {
  it('matches the same tree by exact path or by realpath, and nothing else', async () => {
    stubRealpath();
    const jobs = [
      { id: 'exact', gitWorktreePath: '/root/worktrees/a' },
      { id: 'alias', gitWorktreePath: '/data/worktrees/a' },
      { id: 'other', gitWorktreePath: '/root/worktrees/b' },
      { id: 'gone', gitWorktreePath: '/root/worktrees/deleted' },
      { id: 'none', gitWorktreePath: null },
    ];
    const found = await jobsInWorktree('/root/worktrees/a', jobs);
    expect(found.map((j) => j.id)).toEqual(['exact', 'alias']);
  });

  it('resolves the target once and the candidates concurrently', async () => {
    const rp = stubRealpath();
    const jobs = Array.from({ length: 20 }, (_, i) => ({ id: `j${i}`, gitWorktreePath: `/root/worktrees/x${i}` }));
    await jobsInWorktree('/root/worktrees/a', jobs);
    expect(rp.calls.filter((p) => p === '/root/worktrees/a')).toHaveLength(1);
    expect(rp.calls).toHaveLength(21);
    expect(rp.peak()).toBeGreaterThan(1);
  });

  it('does not touch the filesystem when every candidate matches by string or has no path', async () => {
    const rp = stubRealpath();
    const found = await jobsInWorktree('/root/worktrees/a', [
      { id: 'exact', gitWorktreePath: '/root/worktrees/a' },
      { id: 'none', gitWorktreePath: undefined },
    ]);
    expect(found.map((j) => j.id)).toEqual(['exact']);
    expect(rp.calls).toEqual([]);
  });
});
