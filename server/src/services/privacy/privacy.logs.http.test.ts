/**
 * The server log over HTTP (`GET /api/logs`): it had no permission check and returned every row, among them a coder's
 * end with its job id and stderr. Now it is for administrators. A row naming a browser job's content reaches them as
 * any row does (the team reads the job); a row is dropped only for a caller who may not read the job it names.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb, getDb } from '../../db/index.js';
import { LogService } from '../LogService.js';
import { privacyHarness, h, OWNER, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

describe('a browser job in the server log', () => {
  let t: PrivacyHarness;
  let logs: LogService;

  beforeEach(async () => {
    t = await privacyHarness({ extra: () => ({ logService: (logs = new LogService(getDb(), 'ws_test')) }) });
    logs.warn('session', 'Claude Code process ended: on its own', { jobId: t.job.id, agentId: t.job.channelId, stderr: 'PRIVATE: cookie=abc' });
    logs.info('session', 'Codex chat session ended', { instanceId: 'i1', agentId: t.job.channelId, note: 'PRIVATE too' });
    logs.warn('session', 'Claude Code process ended: on its own', { jobId: t.teamJob.id, stderr: 'team stderr' });
  });

  afterEach(() => closeDb());

  it('is refused to a member who is not an administrator', async () => {
    expect((await t.app.request('/api/logs', { headers: h(DAVE) })).status).toBe(403);
  });

  it('shows the rows naming the browser job to an administrator, as the team reads the job', async () => {
    const res = await t.app.request('/api/logs', { headers: h(OWNER) });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('PRIVATE: cookie=abc');
    expect(text).toContain(t.job.id);
    expect(text).toContain('team stderr');
  });
});
