import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { initDb, getDb, closeDb } from '../db/index.js';
import { WorktreeMetricsService, type WorktreeMetricsProbes } from './WorktreeMetricsService.js';

/**
 * The cache + background-work layer behind /repo/worktrees' size and divergence
 * columns. These tests exist because the endpoint used to BLOCK its response on
 * a `find` walk of every checkout (and a `rev-list --cherry-pick` per worktree)
 * whenever its in-memory cache was empty — i.e. after every server restart —
 * which on a 67-worktree workspace made the Git tab's worktree list take over a
 * minute to appear. The contract now:
 *
 *  - `read()` is synchronous and never waits on a probe. Unknown → null +
 *    pending; known-but-stale → the stale value + pending; fresh → the value.
 *  - probes run in the background, one at a time per kind, deduped per path,
 *    and their results are persisted so a restart serves them instantly.
 *  - every completed probe is pushed as `worktree-metrics:updated`.
 */

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise((res) => setTimeout(res, 10));

describe('WorktreeMetricsService', () => {
  let sqlite: Database.Database;
  let tmp: string;
  // Real directories, because hydration prunes rows whose path no longer exists.
  let wtA: string;
  let wtB: string;
  let now: number;
  let emit: ReturnType<typeof vi.fn>;

  function probes(overrides: Partial<WorktreeMetricsProbes> = {}): WorktreeMetricsProbes {
    return {
      diskUsageBytes: vi.fn(async (p: string) => (p === wtA ? 1000 : 2000)),
      baseDivergence: vi.fn(async (p: string) => (p === wtA
        ? { aheadOfBase: 2, mergedIntoBase: false }
        : { aheadOfBase: 0, mergedIntoBase: false })),
      resolveCommit: vi.fn(async (_repo: string, ref: string) => (ref === 'HEAD' ? 'head-1' : 'base-1')),
      ...overrides,
    };
  }

  function service(p: WorktreeMetricsProbes = probes(), opts: { sizeTtlMs?: number } = {}) {
    return new WorktreeMetricsService({
      sqlite,
      probes: p,
      eventBus: { emit } as any,
      now: () => now,
      sizeTtlMs: opts.sizeTtlMs ?? 5 * 60_000,
    });
  }

  const reqA = (projectId = 'p1') => ({ projectId, worktreePath: wtA, headSha: 'head-1', base: { branch: 'master', sha: 'base-1' } });
  const reqB = (projectId = 'p1') => ({ projectId, worktreePath: wtB, headSha: 'head-1', base: { branch: 'master', sha: 'base-1' } });

  beforeEach(() => {
    initDb({ path: ':memory:' });
    sqlite = (getDb() as any).$client;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-metrics-'));
    wtA = path.join(tmp, 'a'); fs.mkdirSync(wtA);
    wtB = path.join(tmp, 'b'); fs.mkdirSync(wtB);
    now = 1_000_000;
    emit = vi.fn();
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a never-measured worktree reads as pending immediately, without waiting on any probe', async () => {
    const hang = deferred<number | null>();
    const p = probes({ diskUsageBytes: vi.fn(() => hang.promise) });
    const svc = service(p);
    // Synchronous: if read() awaited the walk this test would hang on `hang`.
    expect(svc.read(reqA())).toEqual({
      sizeBytes: null, sizePending: true,
      aheadOfBase: null, mergedIntoBase: null, divergencePending: true,
    });
    hang.resolve(1000);
    await svc.idle();
  });

  it('background probes land in memory AND in the table, and read() then reports them as settled', async () => {
    const svc = service();
    svc.read(reqA());
    await svc.idle();
    expect(svc.read(reqA())).toEqual({
      sizeBytes: 1000, sizePending: false,
      aheadOfBase: 2, mergedIntoBase: false, divergencePending: false,
    });
    expect(sqlite.prepare('SELECT * FROM worktree_metrics WHERE worktree_path = ?').get(wtA)).toMatchObject({
      size_bytes: 1000, size_measured_at: now,
    });
    expect(sqlite.prepare('SELECT * FROM worktree_divergence WHERE worktree_path = ?').get(wtA)).toMatchObject({
      base_branch: 'master', head_sha: 'head-1', base_sha: 'base-1', ahead_of_base: 2, merged_into_base: 0,
    });
  });

  it('every completed probe is pushed as worktree-metrics:updated with the worktree\'s full current reading', async () => {
    const svc = service();
    svc.read(reqA());
    await svc.idle();
    const pushes = emit.mock.calls.filter(([name]) => name === 'worktree-metrics:updated').map(([, payload]) => payload);
    expect(pushes).toHaveLength(2);
    // Whichever kind finished last reports both halves settled; the first one
    // reports its own half settled and the other still pending.
    expect(pushes[pushes.length - 1]).toEqual({
      projectId: 'p1', worktreePath: wtA,
      sizeBytes: 1000, sizePending: false,
      aheadOfBase: 2, mergedIntoBase: false, divergencePending: false,
    });
    for (const push of pushes) expect(push).toMatchObject({ projectId: 'p1', worktreePath: wtA });
    expect(pushes[0].sizePending || pushes[0].divergencePending).toBe(true);
  });

  it('a fresh service on the same database serves persisted metrics instantly — no probe runs', async () => {
    const first = service();
    first.read(reqA());
    await first.idle();

    // "Restart": new instance, same sqlite, probes that must NOT be called.
    const p = probes();
    const second = service(p);
    expect(second.read(reqA())).toEqual({
      sizeBytes: 1000, sizePending: false,
      aheadOfBase: 2, mergedIntoBase: false, divergencePending: false,
    });
    await second.idle();
    expect(p.diskUsageBytes).not.toHaveBeenCalled();
    expect(p.baseDivergence).not.toHaveBeenCalled();
  });

  it('an expired size is served stale + pending and refreshed in the background', async () => {
    const p = probes();
    const svc = service(p, { sizeTtlMs: 1000 });
    svc.read(reqA());
    await svc.idle();
    expect(svc.read(reqA()).sizeBytes).toBe(1000);

    // The tree grew and the TTL elapsed.
    (p.diskUsageBytes as any).mockResolvedValue(5000);
    now += 1001;
    expect(svc.read(reqA())).toMatchObject({ sizeBytes: 1000, sizePending: true, divergencePending: false });
    await svc.idle();
    expect(svc.read(reqA())).toMatchObject({ sizeBytes: 5000, sizePending: false });
    const row = sqlite.prepare('SELECT size_bytes, size_measured_at FROM worktree_metrics WHERE worktree_path = ?').get(wtA) as any;
    expect(row).toEqual({ size_bytes: 5000, size_measured_at: now });
  });

  it('divergence is an exact memo on (head, base): same tips → no recompute; a moved tip → stale value + pending, then recomputed', async () => {
    const p = probes();
    const svc = service(p);
    svc.read(reqA());
    await svc.idle();
    expect(p.baseDivergence).toHaveBeenCalledTimes(1);

    // Same tips: a hit, no work scheduled.
    expect(svc.read(reqA()).divergencePending).toBe(false);
    await svc.idle();
    expect(p.baseDivergence).toHaveBeenCalledTimes(1);

    // The base moved (a merge landed). Serve the previous answer while recomputing.
    (p.resolveCommit as any).mockImplementation(async (_r: string, ref: string) => (ref === 'HEAD' ? 'head-1' : 'base-2'));
    (p.baseDivergence as any).mockResolvedValue({ aheadOfBase: 0, mergedIntoBase: true });
    const moved = { ...reqA(), base: { branch: 'master', sha: 'base-2' } };
    expect(svc.read(moved)).toMatchObject({ aheadOfBase: 2, mergedIntoBase: false, divergencePending: true });
    await svc.idle();
    expect(p.baseDivergence).toHaveBeenCalledTimes(2);
    expect(svc.read(moved)).toMatchObject({ aheadOfBase: 0, mergedIntoBase: true, divergencePending: false });
    const row = sqlite.prepare('SELECT head_sha, base_sha FROM worktree_divergence WHERE worktree_path = ? AND base_branch = ?').get(wtA, 'master') as any;
    expect(row).toEqual({ head_sha: 'head-1', base_sha: 'base-2' });
  });

  it('divergence is per BASE BRANCH: two projects sharing the folder but not the base each get their own answer', async () => {
    const p = probes({
      resolveCommit: vi.fn(async (_r: string, ref: string) => (ref === 'HEAD' ? 'head-1' : `${ref}-sha`)),
      baseDivergence: vi.fn(async (_p: string, base: string) => (base === 'master'
        ? { aheadOfBase: 2, mergedIntoBase: false }
        : { aheadOfBase: 0, mergedIntoBase: true })),
    });
    const svc = service(p);
    const onMaster = { projectId: 'pA', worktreePath: wtA, headSha: 'head-1', base: { branch: 'master', sha: 'master-sha' } };
    const onRelease = { projectId: 'pB', worktreePath: wtA, headSha: 'head-1', base: { branch: 'release', sha: 'release-sha' } };
    svc.read(onMaster);
    svc.read(onRelease); // queued while master's job is still queued — must NOT merge into it
    await svc.idle();
    expect(p.baseDivergence).toHaveBeenCalledTimes(2);
    expect(svc.read(onMaster)).toMatchObject({ aheadOfBase: 2, mergedIntoBase: false, divergencePending: false });
    expect(svc.read(onRelease)).toMatchObject({ aheadOfBase: 0, mergedIntoBase: true, divergencePending: false });
    // Each project's push carried ITS base's values, never the other's.
    const pushes = emit.mock.calls.filter(([n]) => n === 'worktree-metrics:updated').map(([, payload]) => payload);
    for (const push of pushes.filter((x) => x.projectId === 'pA' && !x.divergencePending)) expect(push).toMatchObject({ aheadOfBase: 2, mergedIntoBase: false });
    for (const push of pushes.filter((x) => x.projectId === 'pB' && !x.divergencePending)) expect(push).toMatchObject({ aheadOfBase: 0, mergedIntoBase: true });
    // Both persisted, side by side.
    expect(sqlite.prepare('SELECT base_branch FROM worktree_divergence WHERE worktree_path = ? ORDER BY base_branch').all(wtA))
      .toEqual([{ base_branch: 'master' }, { base_branch: 'release' }]);
  });

  it('a project promised a push by pending:true gets it from the follow-up job that caused the flag', async () => {
    // A's walk is in flight; B (another project on the same folder) asks for the
    // same path → a follow-up is queued. A's push must say pending (the follow-up
    // is real), and the follow-up — even if it finds nothing to do — must push
    // to A as well, or A's row would stay pending forever.
    const walk = deferred<number | null>();
    const p = probes({ diskUsageBytes: vi.fn().mockReturnValueOnce(walk.promise).mockResolvedValue(1000) });
    const svc = service(p);
    svc.read(reqA('pA'));
    await tick(); // A's walk running
    svc.read(reqA('pB')); // follow-up queued with B only
    walk.resolve(1000);
    await svc.idle();
    const sizePushesToA = emit.mock.calls
      .filter(([n, payload]) => n === 'worktree-metrics:updated' && payload.projectId === 'pA')
      .map(([, payload]) => payload.sizePending);
    expect(sizePushesToA[sizePushesToA.length - 1]).toBe(false);
    expect(p.diskUsageBytes).toHaveBeenCalledTimes(1); // the follow-up found it fresh and skipped
  });

  it('a project that re-reads with a NEW base while its size walk is queued gets the new base in its push', async () => {
    const blocker = deferred<number | null>();
    const p = probes({
      diskUsageBytes: vi.fn((wt: string) => (wt === wtB ? blocker.promise : Promise.resolve(1000))),
      resolveCommit: vi.fn(async (_r: string, ref: string) => (ref === 'HEAD' ? 'head-1' : `${ref}-sha`)),
      baseDivergence: vi.fn(async (_p: string, base: string) => (base === 'master'
        ? { aheadOfBase: 2, mergedIntoBase: false }
        : { aheadOfBase: 0, mergedIntoBase: true })),
    });
    const svc = service(p);
    svc.read(reqB()); // B's walk hangs at the head of the size queue
    await tick();
    // A's walk is QUEUED behind it; the project first asks against master…
    svc.read({ projectId: 'pA', worktreePath: wtA, headSha: 'head-1', base: { branch: 'master', sha: 'master-sha' } });
    // …then switches its base to release before the walk runs.
    svc.read({ projectId: 'pA', worktreePath: wtA, headSha: 'head-1', base: { branch: 'release', sha: 'release-sha' } });
    await tick(); // both divergences settle meanwhile
    emit.mockClear();
    blocker.resolve(2000);
    await svc.idle();
    const sizePush = emit.mock.calls.map(([, payload]) => payload).find((x) => x.worktreePath === wtA && x.projectId === 'pA');
    expect(sizePush).toMatchObject({ sizeBytes: 1000, sizePending: false, aheadOfBase: 0, mergedIntoBase: true, divergencePending: false });
  });

  it('a size push carries the divergence for THAT project\'s base', async () => {
    const walk = deferred<number | null>();
    const p = probes({
      diskUsageBytes: vi.fn(() => walk.promise),
      resolveCommit: vi.fn(async (_r: string, ref: string) => (ref === 'HEAD' ? 'head-1' : `${ref}-sha`)),
      baseDivergence: vi.fn(async (_p: string, base: string) => (base === 'master'
        ? { aheadOfBase: 2, mergedIntoBase: false }
        : { aheadOfBase: 0, mergedIntoBase: true })),
    });
    const svc = service(p);
    svc.read({ projectId: 'pA', worktreePath: wtA, headSha: 'head-1', base: { branch: 'master', sha: 'master-sha' } });
    svc.read({ projectId: 'pB', worktreePath: wtA, headSha: 'head-1', base: { branch: 'release', sha: 'release-sha' } });
    await tick(); // both divergences settle; the (shared) walk still hangs
    emit.mockClear();
    walk.resolve(1000);
    await svc.idle();
    const sizePushes = emit.mock.calls.map(([, payload]) => payload);
    expect(sizePushes.find((x) => x.projectId === 'pA')).toMatchObject({ sizeBytes: 1000, aheadOfBase: 2, mergedIntoBase: false, divergencePending: false });
    expect(sizePushes.find((x) => x.projectId === 'pB')).toMatchObject({ sizeBytes: 1000, aheadOfBase: 0, mergedIntoBase: true, divergencePending: false });
  });

  it('the memo is keyed by the tips the probe actually ran against, not the ones the caller quoted', async () => {
    // The caller quotes head-1/base-1 but by the time the job runs the refs
    // have moved on to head-9/base-9: the stored key must say head-9/base-9 so
    // the caller's NEXT read (quoting the new tips) hits, and a read still
    // quoting the old tips misses.
    const p = probes({ resolveCommit: vi.fn(async (_r: string, ref: string) => (ref === 'HEAD' ? 'head-9' : 'base-9')) });
    const svc = service(p);
    svc.read(reqA());
    await svc.idle();
    expect(svc.read({ ...reqA(), headSha: 'head-9', base: { branch: 'master', sha: 'base-9' } }).divergencePending).toBe(false);
    expect(svc.read(reqA()).divergencePending).toBe(true);
  });

  it('a worktree with no resolvable base reads null divergence, not pending, and schedules no divergence work', async () => {
    const p = probes();
    const svc = service(p);
    expect(svc.read({ ...reqA(), base: null })).toMatchObject({
      aheadOfBase: null, mergedIntoBase: null, divergencePending: false, sizePending: true,
    });
    await svc.idle();
    expect(p.baseDivergence).not.toHaveBeenCalled();
    expect(p.diskUsageBytes).toHaveBeenCalledTimes(1);
  });

  it('a probe that fails settles the reading as unavailable (null, not pending) and still pushes', async () => {
    const p = probes({
      diskUsageBytes: vi.fn(async () => { throw new Error('find exploded'); }),
      baseDivergence: vi.fn(async () => { throw new Error('git exploded'); }),
    });
    const svc = service(p);
    svc.read(reqA());
    await svc.idle();
    expect(svc.read(reqA())).toEqual({
      sizeBytes: null, sizePending: false,
      aheadOfBase: null, mergedIntoBase: null, divergencePending: false,
    });
    const last = emit.mock.calls.filter(([n]) => n === 'worktree-metrics:updated').pop()![1];
    expect(last).toMatchObject({ sizePending: false, divergencePending: false });
  });

  it('repeated reads while work is queued or running dedupe to ONE probe per path', async () => {
    const walk = deferred<number | null>();
    const p = probes({ diskUsageBytes: vi.fn(() => walk.promise) });
    const svc = service(p);
    for (let i = 0; i < 5; i += 1) svc.read(reqA());
    await tick(); // the walk is now in flight
    for (let i = 0; i < 5; i += 1) svc.read(reqA());
    walk.resolve(1000);
    await svc.idle();
    expect(p.diskUsageBytes).toHaveBeenCalledTimes(1);
    expect(p.baseDivergence).toHaveBeenCalledTimes(1);
  });

  it('size walks run strictly one at a time', async () => {
    const gates = new Map<string, Deferred<number | null>>();
    const started: string[] = [];
    const p = probes({
      diskUsageBytes: vi.fn((wt: string) => { started.push(wt); const d = deferred<number | null>(); gates.set(wt, d); return d.promise; }),
    });
    const svc = service(p);
    svc.read(reqA());
    svc.read(reqB());
    await tick();
    // Only the first walk has started; the second waits for it to finish.
    expect(started).toEqual([wtA]);
    gates.get(wtA)!.resolve(1000);
    await tick();
    expect(started).toEqual([wtA, wtB]);
    gates.get(wtB)!.resolve(2000);
    await svc.idle();
    expect(svc.read(reqB())).toMatchObject({ sizeBytes: 2000, sizePending: false });
  });

  it('a slow size walk never delays the (cheaper) divergence answer for the same or other worktrees', async () => {
    const walk = deferred<number | null>();
    const p = probes({ diskUsageBytes: vi.fn(() => walk.promise) });
    const svc = service(p);
    svc.read(reqA());
    svc.read(reqB());
    await tick();
    // Divergence for both settled while the first size walk is still hanging.
    expect(svc.read(reqA())).toMatchObject({ divergencePending: false, aheadOfBase: 2, sizePending: true });
    expect(svc.read(reqB())).toMatchObject({ divergencePending: false, aheadOfBase: 0, sizePending: true });
    walk.resolve(1);
    await svc.idle();
  });

  it('invalidate() drops the memory entry and the row, and a later read starts fresh work', async () => {
    const p = probes();
    const svc = service(p);
    svc.read(reqA());
    await svc.idle();
    svc.invalidate(wtA);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM worktree_metrics WHERE worktree_path = ?').get(wtA)).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM worktree_divergence WHERE worktree_path = ?').get(wtA)).toEqual({ n: 0 });
    expect(svc.read(reqA())).toMatchObject({ sizeBytes: null, sizePending: true, aheadOfBase: null, divergencePending: true });
    await svc.idle();
    expect(p.diskUsageBytes).toHaveBeenCalledTimes(2);
    expect(p.baseDivergence).toHaveBeenCalledTimes(2);
  });

  it('a job queued before invalidation is discarded — it never walks the (deleted or recreated) tree', async () => {
    const blocker = deferred<number | null>();
    const p = probes({
      diskUsageBytes: vi.fn((wt: string) => (wt === wtB ? blocker.promise : Promise.resolve(999))),
    });
    const svc = service(p);
    svc.read(reqB()); // B's walk starts and hangs at the head of the queue
    await tick();
    svc.read(reqA()); // A's walk is QUEUED behind it
    svc.invalidate(wtA); // …and A is deleted while queued
    blocker.resolve(2000);
    await svc.idle();
    expect((p.diskUsageBytes as any).mock.calls.filter(([wt]: [string]) => wt === wtA)).toHaveLength(0);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM worktree_metrics WHERE worktree_path = ?').get(wtA)).toEqual({ n: 0 });
  });

  it('an in-flight result for an invalidated path is not written back, and does not answer for the recreated tree', async () => {
    const oldWalk = deferred<number | null>();
    const p = probes({
      diskUsageBytes: vi.fn()
        .mockReturnValueOnce(oldWalk.promise) // the old tree, slow
        .mockResolvedValueOnce(777),          // the recreated tree
    });
    const svc = service(p);
    svc.read(reqA());
    await tick(); // old-generation walk in flight
    svc.invalidate(wtA); // deleted + recreated at the same path
    svc.read(reqA());    // must schedule a NEW walk for the new tree
    oldWalk.resolve(111);
    await svc.idle();
    expect(svc.read(reqA())).toMatchObject({ sizeBytes: 777, sizePending: false });
    expect(sqlite.prepare('SELECT size_bytes FROM worktree_metrics WHERE worktree_path = ?').get(wtA)).toEqual({ size_bytes: 777 });
  });

  it('a push goes to every project that asked about the worktree', async () => {
    const walk = deferred<number | null>();
    const p = probes({ diskUsageBytes: vi.fn(() => walk.promise) });
    const svc = service(p);
    svc.read(reqA('p1'));
    svc.read(reqA('p2'));
    await tick(); // divergence (fast) settles for both projects; the walk still hangs
    const projectsOf = () => emit.mock.calls
      .filter(([n]) => n === 'worktree-metrics:updated')
      .map(([, payload]) => payload.projectId)
      .sort();
    expect(projectsOf()).toEqual(['p1', 'p2']);
    expect(emit.mock.calls.every(([, payload]) => payload.sizePending === true && payload.divergencePending === false)).toBe(true);
    walk.resolve(1000);
    await svc.idle();
    expect(projectsOf()).toEqual(['p1', 'p1', 'p2', 'p2']);
    expect(emit.mock.calls.slice(2).every(([, payload]) => payload.sizePending === false && payload.sizeBytes === 1000)).toBe(true);
  });

  it('hydration drops rows whose worktree no longer exists on disk', async () => {
    const svc = service();
    svc.read(reqA());
    svc.read(reqB());
    await svc.idle();
    fs.rmSync(wtB, { recursive: true, force: true }); // removed behind the server's back

    const p = probes();
    const second = service(p);
    expect(second.read(reqA()).sizePending).toBe(false);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM worktree_metrics WHERE worktree_path = ?').get(wtB)).toEqual({ n: 0 });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM worktree_divergence WHERE worktree_path = ?').get(wtB)).toEqual({ n: 0 });
    // B, if it ever comes back at the same path, is measured afresh.
    fs.mkdirSync(wtB);
    expect(second.read(reqB()).sizePending).toBe(true);
    await second.idle();
  });

  it('idle() resolves immediately when nothing is outstanding', async () => {
    const svc = service();
    await expect(svc.idle()).resolves.toBeUndefined();
  });
});
