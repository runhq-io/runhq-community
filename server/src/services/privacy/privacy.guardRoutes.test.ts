/**
 * The deny-by-default guard decides by the route Hono RUNS (the first matched handler), resolves conversation ids to
 * their job, and the dead `/api/jobs/:id/messages` door (whose `conversationId` named any job's conversation) is gone.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { Hono } from 'hono';
import { closeDb } from '../../db/index.js';
import { createPrivacyGuard } from '../../http/privacyGuard.js';
import { privacyHarness, h, OWNER, DAVE } from './privacyHttpHarness.js';
import type { PrivacyClass } from '../../http/privacyRegistry.js';

afterEach(() => closeDb());

const PRIVATE = 'job_private_1';
const privacy = {
  hasPrivateJobs: () => true,
  canSee: (u: string | null | undefined) => u === 'charlie',
  canAct: (u: string | null | undefined) => u === 'charlie',
  canStop: (u: string | null | undefined) => u === 'charlie',
  privateJobOf: (id: string | null | undefined) => (id === PRIVATE ? PRIVATE : null),
  privateJobsOfTodo: () => [],
  privateJobsOnBranch: () => [],
};

/** Two routes matching one path, registered in `order`; the registry says the param route decides every id itself. */
function overlapping(order: 'static-first' | 'param-first') {
  const classes: Record<string, PrivacyClass> = { 'GET /x/reorder': { privacy: 'denyByDefault' }, 'GET /x/:id': { privacy: 'denyByDefault', owns: 'all' } };
  const app = new Hono<{ Variables: { userId: string | null } }>();
  app.use('*', async (c, next) => {
    c.set('userId', c.req.header('x-user') ?? null);
    await next();
  });
  app.use('*', createPrivacyGuard({ privacy }, { classOf: (key) => classes[key], attemptOf: () => 'act' }));
  const ran: string[] = [];
  const reorder = (c: { json: (b: unknown) => Response }) => { ran.push('reorder'); return c.json({ ok: true }); };
  const byId = (c: { json: (b: unknown) => Response }) => { ran.push(':id'); return c.json({ ok: true }); };
  if (order === 'static-first') {
    app.get('/x/reorder', reorder);
    app.get('/x/:id', byId);
  } else {
    app.get('/x/:id', byId);
    app.get('/x/reorder', reorder);
  }
  return { app, ran };
}

describe('the guard and overlapping routes', () => {
  it('checks the ids of the route Hono runs (the first match), not of a later route that also matches', async () => {
    const { app, ran } = overlapping('static-first');
    // `/x/reorder` runs, and owns nothing: the private job named in its query is the guard's to refuse. Picking the
    // LAST match (`/x/:id`, which decides everything itself) used to let it through.
    const res = await app.request(`/x/reorder?jobId=${PRIVATE}`, { headers: { 'x-user': 'dave' } });
    expect(res.status).toBe(403);
    expect(ran).toEqual([]);
    expect((await app.request(`/x/reorder?jobId=${PRIVATE}`, { headers: { 'x-user': 'charlie' } })).status).toBe(200);
    expect(ran).toEqual(['reorder']);
  });

  it('leaves the ids to the route that runs when it decides them itself', async () => {
    const { app, ran } = overlapping('param-first');
    const res = await app.request(`/x/reorder?jobId=${PRIVATE}`, { headers: { 'x-user': 'dave' } });
    expect(res.status).toBe(200);
    expect(ran).toEqual([':id']);
  });
});

describe('conversations', () => {
  it('resolves a private job’s conversation id to the job on any door that does not own it', async () => {
    const t = await privacyHarness();
    const conv = t.jobService.getLatestConversation(t.job.id);
    expect(conv).not.toBeNull();
    for (const who of [OWNER, DAVE]) {
      const res = await t.app.request('/api/jobs/reorder', { method: 'POST', headers: h(who), body: JSON.stringify({ conversationId: conv!.id }) });
      expect(res.status).toBe(403);
    }
  });

  it('has no /api/jobs/:id/messages door (its conversationId named any job’s conversation, and nothing writes that store)', async () => {
    const t = await privacyHarness();
    const team = t.jobService.getLatestConversation(t.teamJob.id)!;
    expect((await t.app.request(`/api/jobs/${t.teamJob.id}/messages?conversationId=${team.id}`, { headers: h(DAVE) })).status).toBe(404);
    // Naming a browser job's conversation there is a read (the team's): it finds no door either. With no member, it is
    // refused before anything answers.
    const priv = t.jobService.getLatestConversation(t.job.id)!;
    expect((await t.app.request(`/api/jobs/${t.teamJob.id}/messages?conversationId=${priv.id}`, { headers: h(DAVE) })).status).toBe(404);
  });
});
