/**
 * `recordReadyHead` stores the commit a coder declared ready
 * (`runhq ready-for-review`) — what auto-merge holds against the PR's head
 * once the activity monitor re-guesses the job's status from its screen.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';

describe('JobService.recordReadyHead', () => {
  let svc: JobService;
  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });
  afterEach(() => closeDb());

  it('is null before any declaration, then the declared commit — and the latest declaration wins', () => {
    const job = svc.create({ agentId: 'ae_test', projectId: 'project_test', name: 'Fix tests' }, 'ws_test');
    expect(svc.get(job.id)!.readyHeadSha).toBeNull();
    expect(svc.recordReadyHead(job.id, 'aaa111')!.readyHeadSha).toBe('aaa111');
    svc.recordReadyHead(job.id, 'bbb222');
    expect(svc.get(job.id)!.readyHeadSha).toBe('bbb222');
  });

  it('survives status changes: the monitor re-classifying the job does not erase what the coder declared', () => {
    const job = svc.create({ agentId: 'ae_test', projectId: 'project_test', name: 'Fix tests' }, 'ws_test');
    svc.recordReadyHead(job.id, 'aaa111');
    svc.updateStatus(job.id, 'completed');
    svc.updateStatus(job.id, 'needs_help', { statusSummary: 'Agent completed task, now awaiting user command at prompt' });
    expect(svc.get(job.id)!.readyHeadSha).toBe('aaa111');
  });
});
