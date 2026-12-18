/**
 * POST /api/jobs/:id/close — the optional `cleanupWorktree` request, and
 * DELETE /api/jobs/:id/worktree, which now share one removal implementation.
 *
 * The flag is a REQUEST the server re-derives safety for; the route's job is
 * only to pass it through honestly and report back what actually happened, so
 * the UI can say "deleted" or "kept, because…" rather than guess.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';
import { JobLifecycleService } from '../../services/JobLifecycleService.js';

function buildApp(opts?: {
  removeIfSafe?: ReturnType<typeof vi.fn>;
  remove?: ReturnType<typeof vi.fn>;
  assess?: ReturnType<typeof vi.fn>;
}) {
  const db = initDb({ path: ':memory:' });
  const jobService = new JobService(db);
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'ending' }, 'ws_cleanup_test');
  jobService.setGitBranch(job.id, 'ticket-abc', '/wt/ticket-abc');

  const removeIfSafe = opts?.removeIfSafe
    ?? vi.fn(async () => ({ deleted: true, reason: 'merged', branch: 'ticket-abc' }));
  const remove = opts?.remove ?? vi.fn(async () => {});
  const assess = opts?.assess ?? vi.fn(async () => ({ safe: true, reason: 'merged', branch: 'ticket-abc' }));
  const worktreeCleanup = { removeIfSafe, remove, assess } as any;

  // The real lifecycle service, wired to the same cleanup the route uses, so
  // this exercises the actual plumbing rather than a stub of it.
  const jobLifecycleService = new JobLifecycleService({
    jobService,
    channelService: { get: () => null, delete: () => true } as any,
    channelTeardown: { teardown: async (channelId: string) => ({ channelId, steps: [], failures: 0, durationMs: 0 }) } as any,
    worktreeCleanup,
  });

  const app = createJobRoutes({
    config: { serverId: 'ws_cleanup_test', authMode: 'none' },
    roleService: {},
    jobService,
    jobLifecycleService,
    worktreeCleanup,
    projectService: { get: () => ({ startingFolder: '/proj' }) },
    worktreeManager: {},
    eventBus: { emit: vi.fn() },
  } as any);

  return { app, jobService, job, removeIfSafe, remove, assess };
}

const close = (app: any, id: string, body?: unknown) =>
  app.request(`/jobs/${id}/close`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

describe('POST /api/jobs/:id/close — worktree cleanup', () => {
  afterEach(() => closeDb());

  it('leaves the worktree alone when the flag is absent', async () => {
    const ctx = buildApp();

    const res = await close(ctx.app, ctx.job.id);

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe).not.toHaveBeenCalled();
    expect((await res.json()).worktree).toBeNull();
  });

  it('runs the guarded cleanup and reports the deletion', async () => {
    const ctx = buildApp();

    const res = await close(ctx.app, ctx.job.id, { cleanupWorktree: true });

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe).toHaveBeenCalledTimes(1);
    expect((await res.json()).worktree).toEqual({ deleted: true, reason: 'merged', branch: 'ticket-abc' });
  });

  it('reports the reason when the guard declines, still closing the job', async () => {
    const ctx = buildApp({
      removeIfSafe: vi.fn(async () => ({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' })),
    });

    const res = await close(ctx.app, ctx.job.id, { cleanupWorktree: true });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.worktree).toEqual({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' });
    expect(body.data.status).toBe('completed');
  });

  it('passes discardWork through only when asked', async () => {
    const ctx = buildApp({ removeIfSafe: vi.fn(async () => ({ deleted: true, reason: 'unmerged', branch: 'ticket-abc' })) });

    const res = await close(ctx.app, ctx.job.id, { cleanupWorktree: true, discardWork: true });

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe.mock.calls[0][2]).toEqual({ discardWork: true });
    expect((await res.json()).worktree).toEqual({ deleted: true, reason: 'unmerged', branch: 'ticket-abc' });

    const plain = buildApp();
    await close(plain.app, plain.job.id, { cleanupWorktree: true });
    expect(plain.removeIfSafe.mock.calls[0][2]).toEqual({ discardWork: false });
  });

  it('closes the session even when an empty body is posted', async () => {
    // The existing client posts no body at all; that must keep working.
    const ctx = buildApp();

    const res = await close(ctx.app, ctx.job.id, {});

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe).not.toHaveBeenCalled();
  });
});

// Deleting a finished job offers the same guarded cleanup as ending one: a
// job ended without it (or one that finished on its own) used to take its
// worktree's existence with it, leaving the checkout on disk with nothing in
// the app pointing at it any more.
describe('DELETE /api/jobs/:id — worktree cleanup', () => {
  afterEach(() => closeDb());

  const del = (app: any, id: string, body?: unknown) =>
    app.request(`/jobs/${id}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('leaves the worktree alone when the flag is absent', async () => {
    const ctx = buildApp();

    const res = await del(ctx.app, ctx.job.id);

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe).not.toHaveBeenCalled();
    expect((await res.json()).worktree).toBeNull();
    expect(ctx.jobService.get(ctx.job.id)).toBeNull();
  });

  it('runs the guarded cleanup before the job row goes, and reports it', async () => {
    const ctx = buildApp();

    const res = await del(ctx.app, ctx.job.id, { cleanupWorktree: true });

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe).toHaveBeenCalledTimes(1);
    // The guard reads the branch and path off the job — it must still be there.
    expect(ctx.removeIfSafe.mock.calls[0][0]).toMatchObject({ id: ctx.job.id, gitWorktreePath: '/wt/ticket-abc' });
    expect((await res.json()).worktree).toEqual({ deleted: true, reason: 'merged', branch: 'ticket-abc' });
    expect(ctx.jobService.get(ctx.job.id)).toBeNull();
  });

  it('discards the worktree\'s unmerged work when asked', async () => {
    const ctx = buildApp({ removeIfSafe: vi.fn(async () => ({ deleted: true, reason: 'unmerged', branch: 'ticket-abc' })) });

    const res = await del(ctx.app, ctx.job.id, { cleanupWorktree: true, discardWork: true });

    expect(res.status).toBe(200);
    expect(ctx.removeIfSafe.mock.calls[0][2]).toEqual({ discardWork: true });
    expect((await res.json()).worktree).toEqual({ deleted: true, reason: 'unmerged', branch: 'ticket-abc' });
  });

  it('answers 409 to a second delete of a job whose delete is still running', async () => {
    let release!: () => void;
    const ctx = buildApp({
      removeIfSafe: vi.fn(() => new Promise((r) => { release = () => r({ deleted: true, reason: 'merged', branch: 'ticket-abc' }); })),
    });

    const first = del(ctx.app, ctx.job.id, { cleanupWorktree: true });
    await vi.waitFor(() => expect(ctx.removeIfSafe).toHaveBeenCalledTimes(1));
    const second = await del(ctx.app, ctx.job.id, { cleanupWorktree: true });
    expect(second.status).toBe(409);

    release();
    expect((await first).status).toBe(200);
    expect(ctx.removeIfSafe).toHaveBeenCalledTimes(1);
  });

  it('deletes the job with a 207 when the worktree removal throws', async () => {
    const ctx = buildApp({ removeIfSafe: vi.fn(async () => { throw new Error('worktree is locked'); }) });

    const res = await del(ctx.app, ctx.job.id, { cleanupWorktree: true });

    expect(res.status).toBe(207);
    expect((await res.json()).worktree).toBeNull();
    expect(ctx.jobService.get(ctx.job.id)).toBeNull();
  });

  it('still deletes the job when the guard declines, and says why the worktree stayed', async () => {
    const ctx = buildApp({
      removeIfSafe: vi.fn(async () => ({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' })),
    });

    const res = await del(ctx.app, ctx.job.id, { cleanupWorktree: true });

    expect(res.status).toBe(200);
    expect((await res.json()).worktree).toEqual({ deleted: false, reason: 'uncommitted', branch: 'ticket-abc' });
    expect(ctx.jobService.get(ctx.job.id)).toBeNull();
  });
});

describe('DELETE /api/jobs/:id/worktree', () => {
  afterEach(() => closeDb());

  it('removes the worktree through the shared cleanup', async () => {
    // This endpoint used to read `project.projectPath` — a field Project does
    // not have — so it answered 400 for every project that ever existed.
    const ctx = buildApp();

    const res = await ctx.app.request(`/jobs/${ctx.job.id}/worktree`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(ctx.remove).toHaveBeenCalledTimes(1);
  });
});

describe('GET /api/jobs/:id/worktree-cleanup', () => {
  afterEach(() => closeDb());

  it('reports the verdict so the dialog can offer cleanup', async () => {
    // The dialog must not re-implement the predicate: one guard, asked directly,
    // so what the checkbox promises and what the close actually does cannot drift.
    const ctx = buildApp();

    const res = await ctx.app.request(`/jobs/${ctx.job.id}/worktree-cleanup`);

    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ safe: true, reason: 'merged', branch: 'ticket-abc' });
  });

  it('reports why cleanup is not on offer', async () => {
    const ctx = buildApp({
      assess: vi.fn(async () => ({ safe: false, reason: 'unmerged', branch: 'ticket-abc' })),
    });

    const res = await ctx.app.request(`/jobs/${ctx.job.id}/worktree-cleanup`);

    expect((await res.json()).data).toEqual({ safe: false, reason: 'unmerged', branch: 'ticket-abc' });
  });

  it('404s for a job that does not exist', async () => {
    const ctx = buildApp();

    const res = await ctx.app.request('/jobs/job_nope/worktree-cleanup');

    expect(res.status).toBe(404);
  });
});
