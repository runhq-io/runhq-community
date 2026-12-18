/**
 * POST /api/jobs/:id/pin — pin or unpin a job. A pinned job is exempt from
 * every automatic removal (see JobService.setPinned / archive). Same
 * `manage_jobs` gate as rename; broadcasts `job:change` so every client's
 * sidebar reflects the pin at once.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';

/**
 * A stand-in for the reason an automatic sweep gives. `archive()` requires one,
 * so every archive in these tests names itself the way production does.
 */
const SWEEP_REASON = {
  kind: 'deploy_promotion',
  environmentId: 'denv_test',
  environmentName: 'production',
  deployId: 'dep_test',
  commitSha: 'abc1234',
  gitBranch: 'ticket-test',
  triggeredByUserId: null,
} as const;


function buildApp() {
  const db = initDb({ path: ':memory:' });
  const jobService = new JobService(db);
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'pin me' }, 'ws_pin_test');
  const emit = vi.fn();
  // authMode 'none' short-circuits the permission helpers; the rest of RouteDeps
  // is unused by this route.
  const app = createJobRoutes({
    config: { serverId: 'ws_pin_test', authMode: 'none' },
    roleService: {},
    jobService,
    eventBus: { emit },
  } as any);
  return { app, jobService, job, emit };
}

const pin = (app: ReturnType<typeof buildApp>['app'], id: string, body: unknown) =>
  app.request(`/jobs/${id}/pin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/jobs/:id/pin', () => {
  let ctx: ReturnType<typeof buildApp>;
  beforeEach(() => { ctx = buildApp(); });
  afterEach(() => closeDb());

  it('pins the job, returns it, and broadcasts job:change', async () => {
    const res = await pin(ctx.app, ctx.job.id, { pinned: true });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(typeof body.data.pinnedAt).toBe('number');
    expect(ctx.jobService.get(ctx.job.id)?.pinnedAt).toBe(body.data.pinnedAt);
    expect(ctx.emit).toHaveBeenCalledWith('job:change', expect.objectContaining({ id: ctx.job.id, pinnedAt: body.data.pinnedAt }), 'updated');
  });

  it('unpins the job', async () => {
    ctx.jobService.setPinned(ctx.job.id, true);

    const res = await pin(ctx.app, ctx.job.id, { pinned: false });

    expect(res.status).toBe(200);
    expect((await res.json()).data.pinnedAt).toBeNull();
    expect(ctx.jobService.get(ctx.job.id)?.pinnedAt).toBeNull();
  });

  it('400s when pinned is not a boolean', async () => {
    const res = await pin(ctx.app, ctx.job.id, { pinned: 'yes' });
    expect(res.status).toBe(400);
    expect(ctx.emit).not.toHaveBeenCalled();
  });

  it('404s for an unknown job', async () => {
    const res = await pin(ctx.app, 'job_missing', { pinned: true });
    expect(res.status).toBe(404);
  });

  it('a pinned job survives the automatic archive', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');
    await pin(ctx.app, ctx.job.id, { pinned: true });

    expect(ctx.jobService.archive(ctx.job.id, SWEEP_REASON)).toBe(false);
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toBeNull();
  });
});
