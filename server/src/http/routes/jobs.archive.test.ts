/**
 * POST /api/jobs/:id/archive — archive or UN-archive a job by hand.
 *
 * Archiving was automatic-only: two sweeps wrote `archived_at`, nothing ever
 * cleared it for a user, and a job that had been archived was gone from every
 * list query with no way back short of a deep link. This route is the door
 * back, and the hand-archive that pairs with it.
 *
 * Same `manage_jobs` gate as pin/rename, and it broadcasts `job:change` so
 * every client's sidebar moves the row at once.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';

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
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'archive me' }, 'ws_archive_test');
  const emit = vi.fn();
  const app = createJobRoutes({
    config: { serverId: 'ws_archive_test', authMode: 'none' },
    roleService: {},
    jobService,
    eventBus: { emit },
  } as any);
  return { app, jobService, job, emit };
}

const archive = (app: ReturnType<typeof buildApp>['app'], id: string, body: unknown) =>
  app.request(`/jobs/${id}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/jobs/:id/archive', () => {
  let ctx: ReturnType<typeof buildApp>;
  beforeEach(() => { ctx = buildApp(); });
  afterEach(() => closeDb());

  it('un-archives a job a deploy had archived, and broadcasts job:change', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');
    ctx.jobService.archive(ctx.job.id, SWEEP_REASON);

    const res = await archive(ctx.app, ctx.job.id, { archived: false });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.archivedAt).toBeNull();
    expect(body.data.archiveReason).toBeNull();
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toBeNull();
    expect(ctx.emit).toHaveBeenCalledWith('job:change', expect.objectContaining({ id: ctx.job.id, archivedAt: null }), 'updated');
  });

  it('a job un-archived here stays out of every later automatic archive', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');
    ctx.jobService.archive(ctx.job.id, SWEEP_REASON);

    const res = await archive(ctx.app, ctx.job.id, { archived: false });

    expect((await res.json()).data.keptAt).toEqual(expect.any(Number));
    // The next deploy of its branch: a NEWER cause than the click.
    expect(ctx.jobService.archive(ctx.job.id, SWEEP_REASON, Date.now() + 60_000)).toBe(false);
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).toBeNull();
  });

  it('archives a job by hand and records that a user did it', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');

    const res = await archive(ctx.app, ctx.job.id, { archived: true });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(typeof body.data.archivedAt).toBe('number');
    expect(body.data.archiveReason).toMatchObject({ kind: 'manual' });
  });

  it('archives a job the automatic sweep would refuse (pinned / still working)', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'working');
    ctx.jobService.setPinned(ctx.job.id, true);

    const res = await archive(ctx.app, ctx.job.id, { archived: true });

    expect(res.status).toBe(200);
    expect(ctx.jobService.get(ctx.job.id)?.archivedAt).not.toBeNull();
  });

  it('is idempotent — re-archiving an archived job returns it unchanged', async () => {
    ctx.jobService.updateStatus(ctx.job.id, 'completed');
    const first = await archive(ctx.app, ctx.job.id, { archived: true });
    const firstAt = (await first.json()).data.archivedAt;

    const res = await archive(ctx.app, ctx.job.id, { archived: true });

    expect(res.status).toBe(200);
    expect((await res.json()).data.archivedAt).toBe(firstAt);
  });

  it('400s when archived is not a boolean', async () => {
    const res = await archive(ctx.app, ctx.job.id, { archived: 'yes' });
    expect(res.status).toBe(400);
    expect(ctx.emit).not.toHaveBeenCalled();
  });

  it('404s for an unknown job', async () => {
    const res = await archive(ctx.app, 'job_missing', { archived: false });
    expect(res.status).toBe(404);
  });
});
