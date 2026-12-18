/**
 * `clearError` retires a job's user-facing warning without disturbing its
 * lifecycle.
 *
 * The only warning written today is the PR-open failure stamped by the
 * ready-for-review route, and the commonest one is a lie the user acts on: the
 * coder finishes with `git push && runhq ready-for-review` in one shell command,
 * so the ready signal beats GitHub's push webhook to the BE, which answers "No
 * pushed commits found for this branch yet — commit and push your changes, then
 * try again" about a branch pushed a second earlier. The fact that retires it —
 * a pull request now exists — says nothing about where the job is in its life,
 * which is why this is not `updateStatus(id, job.status, { error: null })`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';

const SERVER_ID = 'ws_test_clear_error';
const WARNING = 'No pushed commits found for this branch yet — commit and push your changes, then try again.';

describe('JobService.clearError', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  function completedJobWithWarning() {
    const job = svc.create({ agentId: 'ae_test', projectId: 'project_test', name: 'Test Job' }, SERVER_ID);
    svc.updateStatus(job.id, 'completed', { statusSummary: 'Done', error: WARNING });
    return svc.get(job.id)!;
  }

  it('clears the warning and returns the updated job', () => {
    const job = completedJobWithWarning();
    expect(job.error).toBe(WARNING);

    const cleared = svc.clearError(job.id);

    expect(cleared?.error).toBeNull();
    expect(svc.get(job.id)!.error).toBeNull();
  });

  it('leaves the lifecycle untouched — status, summary and the rest anchor', () => {
    const job = completedJobWithWarning();
    const closedAtBefore = job.closedAt;

    const cleared = svc.clearError(job.id)!;

    expect(cleared.status).toBe('completed');
    expect(cleared.statusSummary).toBe('Done');
    // The rest anchor drives the auto-archive timer; retiring a warning must not
    // push it forward and keep a finished job "freshly completed" forever.
    expect(cleared.closedAt).toBe(closedAtBefore);
  });

  it('returns null when there is nothing to clear, so the caller skips the broadcast', () => {
    const job = svc.create({ agentId: 'ae_test', projectId: 'project_test', name: 'Test Job' }, SERVER_ID);
    expect(svc.get(job.id)!.error).toBeNull();

    expect(svc.clearError(job.id)).toBeNull();
  });

  it('returns null for a job that does not exist', () => {
    expect(svc.clearError('job_nope')).toBeNull();
  });
});
