import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import { DeployAuditReportError } from '../../services/DeployService.js';
import { jobTokenRouteMatcher } from '../jobTokenRoutes.js';

const isJobTokenRoute = jobTokenRouteMatcher();
import { registerJobAuditRoutes } from './jobAudit.js';

// `runhq audit report`: only the audit job's own token gets in, the body goes
// to DeployService as-is, and its refusals come back with their status and
// words for the CLI to print.

const SECRET = 'sek';
const JOBS: Record<string, { id: string; projectId: string }> = { a1: { id: 'a1', projectId: 'p1' } };

function makeApp(receive = vi.fn((_job: unknown, _raw: unknown) => ({ outcome: 'passed' as const, runs: [] }))) {
  const app = new Hono();
  registerJobAuditRoutes(app, { jobReadyTokenSecret: SECRET, jobService: { get: (id) => JOBS[id] ?? null }, deployService: { receiveAuditJobReport: receive } });
  const post = (job: string, body: string, token: string | null = createJobReadyToken(job, SECRET)) =>
    app.request(`/jobs/${job}/audit/report`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'X-RunHQ-Job-Token': token } : {}) }, body });
  return { post, receive };
}

describe('POST /jobs/:id/audit/report', () => {
  it('is a job-token route', () => {
    expect(isJobTokenRoute('/api/jobs/a1/audit/report')).toBe(true);
    expect(isJobTokenRoute('/api/jobs/a1/audit/other')).toBe(false);
  });

  it('passes the job and the parsed body to DeployService', async () => {
    const { post, receive } = makeApp();
    const res = await post('a1', '{"summary":"s","findings":[],"coverage":{"complete":true,"notReviewed":null}}');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { outcome: 'passed', runs: [] } });
    expect(receive).toHaveBeenCalledWith(JOBS.a1, { summary: 's', findings: [], coverage: { complete: true, notReviewed: null } });
  });

  it('refuses another job\'s token, no token, and an unknown job', async () => {
    const { post, receive } = makeApp();
    expect((await post('a1', '{}', createJobReadyToken('other', SECRET))).status).toBe(403);
    expect((await post('a1', '{}', null)).status).toBe(403);
    expect((await post('nope', '{}')).status).toBe(404);
    expect(receive).not.toHaveBeenCalled();
  });

  it('answers a body that is not JSON, and DeployService\'s refusals, with their words', async () => {
    const { post } = makeApp(vi.fn(() => { throw new DeployAuditReportError('This audit was already reported', 409); }));
    const bad = await post('a1', '{ nope');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/not valid JSON/);
    const dup = await post('a1', '{}');
    expect(dup.status).toBe(409);
    expect(await dup.json()).toEqual({ ok: false, error: 'This audit was already reported' });
  });
});
