/**
 * `describeJobArchiveReason` is the single sentence every surface shows for an
 * archived job. The point of the whole feature is that a job which vanished can
 * say what took it, so these tests pin that the sentence names the thing the
 * user would go looking for: the environment, the branch, the rule.
 */
import { describe, it, expect } from 'vitest';
import { describeJobArchiveReason } from './index.js';

describe('describeJobArchiveReason', () => {
  it('names the deploy, its environment and the branch', () => {
    const text = describeJobArchiveReason({
      kind: 'deploy_promotion',
      environmentId: 'denv_1',
      environmentName: 'production',
      deployId: 'dep_1',
      commitSha: '0123456789abcdef0123456789abcdef01234567',
      gitBranch: 'ticket-e0000031',
      triggeredByUserId: 'u1',
    });

    expect(text).toContain('production');
    expect(text).toContain('ticket-e0000031');
    expect(text, 'the short sha, not the full one').toContain('0123456');
    expect(text).not.toContain('0123456789abc');
  });

  it('survives a deploy reason with nothing but its environment id', () => {
    const text = describeJobArchiveReason({
      kind: 'deploy_promotion',
      environmentId: 'denv_1',
      environmentName: null,
      deployId: null,
      commitSha: null,
      gitBranch: null,
      triggeredByUserId: null,
    });

    expect(text).toContain('deploy environment');
    expect(text).not.toContain('null');
    expect(text).not.toContain('undefined');
  });

  it('gives the auto-close rule its threshold in the unit it was configured in', () => {
    const text = describeJobArchiveReason({
      kind: 'deployed_threshold',
      canonicalTaskId: 't1',
      taskStatus: 'deployed:denv_1',
      environmentId: 'denv_1',
      environmentName: 'staging',
      thresholdMs: 86_400_000,
    });

    expect(text).toContain('staging');
    expect(text).toContain('1 day');
  });

  it('pluralises a multi-day threshold and falls back through hours and minutes', () => {
    const base = { kind: 'deployed_threshold', canonicalTaskId: 't1', taskStatus: 'deployed:denv_1', environmentId: null, environmentName: null } as const;
    expect(describeJobArchiveReason({ ...base, thresholdMs: 3 * 86_400_000 })).toContain('3 days');
    expect(describeJobArchiveReason({ ...base, thresholdMs: 2 * 3_600_000 })).toContain('2 hours');
    expect(describeJobArchiveReason({ ...base, thresholdMs: 90_000 })).toContain('1 minute');
  });

  it('names the person when a user archived it, and stays truthful without a name', () => {
    expect(describeJobArchiveReason({ kind: 'manual', userId: 'u1' }, { actorName: 'Ada' })).toBe('Archived by Ada.');
    expect(describeJobArchiveReason({ kind: 'manual', userId: 'u1' })).toContain('a user');
  });

  it('says what it can about a job archived before reasons were recorded', () => {
    const text = describeJobArchiveReason(null);
    expect(text).toContain('Archived');
    expect(text).toContain('before RunHQ recorded why');
  });

  it('says a deploy audit job was archived once its report was recorded', () => {
    expect(describeJobArchiveReason({ kind: 'deploy_audit_reported', auditName: 'Security', deployId: 'drun_1', environmentName: 'production' }))
      .toBe('Archived after its report: the Security audit is recorded on the deploy to production.');
  });
});
