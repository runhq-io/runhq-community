/**
 * The approval-gate HTTP API: a held agent action is listed only to who may
 * answer it, answering it settles the waiting gate, and an id that is not the
 * caller's to answer reads exactly like one that no longer waits.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { ApprovalQueue, type ApprovalDecision, type ApprovalRequest } from '../../services/agentSafety/approvalGate.js';
import { createAgentApprovalRoutes } from './agentApprovals.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const config = { authMode: 'token', serverId: 'srv_approvals' } as unknown as Config;

/** Who holds what: `admin` everything; `dev` may drive the jobs in channel `ch-team`; `guest` nothing. */
const PERMS: Record<string, { server: Record<string, boolean>; channels: Record<string, Record<string, boolean>> }> = {
  admin: { server: { administrator: true }, channels: { 'ch-team': { administrator: true } } },
  dev: { server: { manage_project: false }, channels: { 'ch-team': { interact_agent: true } } },
  lead: { server: { manage_project: true }, channels: {} },
  guest: { server: {}, channels: {} },
};
/** `job-private` belongs to `dev` alone. */
const roleService = {
  resolveAgentPermissions: (_serverId: string, userId: string, channelId: string) =>
    channelId ? PERMS[userId]?.channels[channelId] ?? {} : PERMS[userId]?.server ?? {},
  privateAccessOf: (id: string | null | undefined, userId: string | null | undefined) =>
    id === 'job-private' && userId !== 'dev' ? 'none' : 'all',
} as unknown as RouteDeps['roleService'];
const jobs: Record<string, { channelId: string }> = {
  'job-team': { channelId: 'ch-team' },
  'job-private': { channelId: 'ch-team' },
};

let queue: ApprovalQueue;
afterEach(() => {
  for (const a of queue.list()) queue.answer(a.id, 'deny');
});

function app(userId: string) {
  const api = new Hono<{ Variables: Variables }>();
  api.use('*', async (c, next) => {
    c.set('userId', userId);
    c.set('isOwner', false);
    await next();
  });
  api.route('/api', createAgentApprovalRoutes({ config, roleService, approvals: queue, jobs: { get: (id) => jobs[id] ?? null } }));
  return api;
}

const ask = (req: Partial<ApprovalRequest>): Promise<ApprovalDecision> =>
  queue.request({ kind: 'egress-host', projectId: 'p1', jobId: null, subject: 'registry.npmjs.org:443', summary: 'Reach npm', ...req });

const list = async (userId: string, query = '') => {
  const res = await app(userId).request(`/api/agent-approvals${query}`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: Array<{ id: string; subject: string }> }).data;
};
const answer = (userId: string, id: string, body: unknown) =>
  app(userId).request(`/api/agent-approvals/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('agent approvals API', () => {
  it('lists each approval only to who may answer it, filtered by project and job', async () => {
    queue = new ApprovalQueue();
    void ask({ jobId: 'job-team', subject: 'team' });
    void ask({ jobId: 'job-private', subject: 'private' });
    void ask({ jobId: null, subject: 'project-terminal' });
    void ask({ projectId: null, jobId: null, subject: 'server' });

    expect((await list('admin')).map((a) => a.subject).sort()).toEqual(['project-terminal', 'server', 'team']);
    expect((await list('dev')).map((a) => a.subject).sort()).toEqual(['private', 'team']);
    expect((await list('lead')).map((a) => a.subject)).toEqual(['project-terminal']);
    expect(await list('guest')).toEqual([]);
    expect((await list('admin', '?jobId=job-team')).map((a) => a.subject)).toEqual(['team']);
    expect((await list('admin', '?projectId=other'))).toEqual([]);
  });

  it('an answer settles the waiting gate with that decision, once', async () => {
    queue = new ApprovalQueue();
    const decided = ask({ jobId: 'job-team', offerAlways: true });
    const [approval] = await list('dev');

    const res = await answer('dev', approval.id, { decision: 'allowAlways' });
    expect(res.status).toBe(200);
    expect(await decided).toBe('allowAlways');
    expect((await answer('dev', approval.id, { decision: 'deny' })).status).toBe(404);
  });

  it('refuses a caller who may not answer it exactly as an approval that no longer waits, leaving it waiting', async () => {
    queue = new ApprovalQueue();
    let settled: ApprovalDecision | null = null;
    void ask({ jobId: 'job-private' }).then((d) => { settled = d; });
    const [approval] = await list('dev');

    for (const who of ['admin', 'guest']) {
      const res = await answer(who, approval.id, { decision: 'allow' });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ success: false, error: 'That approval is no longer waiting' });
    }
    expect((await answer('admin', 'no-such-id', { decision: 'allow' })).status).toBe(404);
    expect(settled).toBeNull();
    expect(queue.list()).toHaveLength(1);
  });

  it('takes only allow, allowAlways or deny', async () => {
    queue = new ApprovalQueue();
    void ask({});
    const [approval] = await list('admin');
    for (const body of [{ decision: 'yes' }, {}, { decision: 'allow', extra: 1 }]) {
      expect((await answer('admin', approval.id, body)).status).toBe(400);
    }
    expect(queue.list()).toHaveLength(1);
  });
});
