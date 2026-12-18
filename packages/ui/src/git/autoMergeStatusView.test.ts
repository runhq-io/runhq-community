import { describe, it, expect } from 'vitest';
import type { AutoMergeStatus, PrAudit } from '@runhq/server-protocol';
import { autoMergeStatusView, type AutoMergeStatusViewInput } from './autoMergeStatusView';

const status = (over: Partial<AutoMergeStatus>): AutoMergeStatus => ({
  projectId: 'p1', branch: 'ticket-x', jobId: 'j1', decision: 'audit_pending', prNumber: 7, headSha: 'h2',
  since: 0, trustGap: null, refusal: null, ...over,
});

const view = (over: Partial<AutoMergeStatusViewInput>) => autoMergeStatusView({
  status: status({}),
  audit: null,
  prHeadSha: 'h2',
  link: { autoFixEnabled: true, autoResolveConflictsEnabled: false },
  nameOf: (id) => ({ u_jev: 'Jev', u_suha: 'Suha' } as Record<string, string>)[id] ?? null,
  relative: () => 'in 3m',
  ...over,
});

const audit = (over: Partial<PrAudit>) => ({ status: 'completed', verdict: 'pass', headSha: 'h2', issues: [], error: null, ...over } as PrAudit);

describe('autoMergeStatusView — the audit waits', () => {
  // Regression: a PR read "Done" + Merge for 13 minutes: audit ran, failed,
  // a fix round ran, a re-audit ran, then it merged. Each step now has words.
  it('says it is auditing', () => {
    expect(view({ audit: audit({ status: 'running', verdict: null }) })).toMatchObject({
      label: 'Auditing', headline: 'Merges itself if the audit passes.', actions: ['open_audit'],
    });
  });

  it('says the audit failed and auto-fix is on it', () => {
    expect(view({ audit: audit({ verdict: 'fail', issues: [{}, {}] as never }) })).toMatchObject({
      tone: 'waiting', label: 'Audit failed', detail: 'The audit found 2 issues. Auto-fix starts the coder on them.',
    });
  });

  // A real PR: three fix rounds, each re-audit found new issues; auto-fix
  // stopped at the cap — and the header still read "Audit failed … Auto-fix
  // starts the coder on them", a fix round that was never coming.
  it('says auto-fix stopped after its rounds and hands it over', () => {
    const stopped = audit({ verdict: 'fail', issues: [{}, {}, {}] as never, autoFixStopped: { reason: 'round_cap', rounds: 3, at: 1 } });
    expect(view({ audit: stopped })).toMatchObject({
      tone: 'attention',
      label: 'Auto-fix stopped after 3 rounds',
      headline: 'Needs you: won’t merge until an audit passes.',
      detail: 'Auto-fix ran 3 rounds and the audit still found 3 issues. Fix them and it merges after the re-audit, or merge it yourself.',
      actions: ['open_audit', 'fix_audit'],
    });
  });

  it('says auto-fix stopped when a round pushed nothing', () => {
    const stopped = audit({ verdict: 'fail', issues: [{}] as never, autoFixStopped: { reason: 'no_changes', rounds: 1, at: 1 } });
    expect(view({ audit: stopped })).toMatchObject({ tone: 'attention', label: 'Auto-fix stopped' });
  });

  it('offers to fix the findings when auto-fix is off', () => {
    expect(view({ audit: audit({ verdict: 'fail', issues: [{}] as never }), link: { autoFixEnabled: false } })).toMatchObject({
      tone: 'attention', label: 'Audit failed', actions: ['open_audit', 'fix_audit'],
    });
  });

  it('says the coder is fixing the findings — while the audit waits and while the job works', () => {
    const fixing = audit({ status: 'fixing', verdict: 'fail', issues: [{}, {}, {}] as never });
    for (const decision of ['audit_pending', 'job_busy'] as const) {
      expect(view({ status: status({ decision }), audit: fixing })).toMatchObject({
        label: 'Fixing audit findings',
        detail: 'The audit found 3 issues. The coder is fixing them; the fix is audited again before it merges.',
      });
    }
  });

  it('says an audit that errored, with its reason', () => {
    expect(view({ audit: audit({ status: 'error', verdict: null, error: 'model overloaded' }) })).toMatchObject({
      tone: 'attention', label: 'Audit errored',
      detail: 'The audit couldn’t finish: model overloaded. Run it again from the pull request, or merge it yourself.',
    });
  });

  it('says a pass at an older commit is waiting for the re-audit', () => {
    expect(view({ audit: audit({ headSha: 'h1' }) })?.label).toBe('Waiting for re-audit');
  });

  it('says no audit has finished yet', () => {
    expect(view({ audit: null })?.label).toBe('Waiting for audit');
  });
});

describe('autoMergeStatusView — every other hold says why, with its fix', () => {
  it('names who is not on the list, and opens the list', () => {
    expect(view({ status: status({ decision: 'not_trusted', trustGap: { kind: 'people', userIds: ['u_jev', 'u_gone'] } }) })).toMatchObject({
      label: 'Manual merge',
      detail: 'Jev and someone not in the member directory aren’t on the “Whose work merges itself” team list in Settings › Jobs › Automation. Add them there, or merge it yourself.',
      actions: ['open_settings'],
    });
  });

  it('says the widget ticket’s app user is not on the app users list, and opens it', () => {
    expect(view({ status: status({ decision: 'not_trusted', trustGap: { kind: 'app_user', userId: 'wu-1' } }) })).toMatchObject({
      label: 'Manual merge', actions: ['open_settings'],
    });
  });

  it('says an error report never merges itself', () => {
    expect(view({ status: status({ decision: 'not_trusted', trustGap: { kind: 'source', source: 'errors' } }) })).toMatchObject({
      detail: 'Error-report tasks never merge themselves. Merge it yourself.', actions: [],
    });
  });

  it('offers to mark the task done', () => {
    expect(view({ status: status({ decision: 'task_not_done' }) })?.actions).toEqual(['mark_task_done']);
  });

  it('offers to resolve conflicts when auto-resolve is off', () => {
    expect(view({ status: status({ decision: 'conflicts' }) })).toMatchObject({ label: 'Held by conflicts', actions: ['resolve_conflicts'] });
    expect(view({ status: status({ decision: 'conflicts' }), link: { autoResolveConflictsEnabled: true } })?.label).toBe('Resolving conflicts');
  });

  it('says what GitHub refused and when it tries again', () => {
    expect(view({ status: status({ decision: 'refused', refusal: { reason: 'Required status check "ci" is expected', attempt: 2, maxAttempts: 5, retryAt: 9 } }) })).toMatchObject({
      label: 'GitHub refused · retrying',
      headline: 'Tries again in 3m.',
      detail: 'GitHub refused the merge (attempt 2 of 5): Required status check "ci" is expected.',
      actions: ['retry', 'open_on_github'],
    });
  });

  it('says when auto-merge stopped trying, and offers to try again', () => {
    expect(view({ status: status({ decision: 'refused', refusal: { reason: 'Review required.', attempt: 5, maxAttempts: 5, retryAt: null } }) })).toMatchObject({
      tone: 'attention', label: 'GitHub refused', headline: 'Auto-merge stopped trying.', actions: ['retry', 'open_on_github'],
    });
  });

  it('says it is merging', () => {
    expect(view({ status: status({ decision: 'in_flight' }) })).toMatchObject({ tone: 'merging', label: 'Merging' });
  });

  it.each(['off', 'no_job', 'no_pr', 'merged'] as const)('says nothing when the decision is %s', (decision) => {
    expect(view({ status: status({ decision }) })).toBeNull();
  });

  it('says nothing before the server has answered', () => {
    expect(view({ status: null })).toBeNull();
  });
});
