import { describe, it, expect } from 'vitest';
import {
  blockingDeployAuditFindings,
  closeOutDeployAudits,
  defaultDeployAuditIds,
  deployAuditCooldown,
  deployAuditOutcomeBlocks,
  lastDeployAuditPass,
  normalizeDeployAuditCooldownHours,
  deployAuditPreset,
  deployAuditsForEnvironment,
  normalizeDeployAuditSkillUrl,
  normalizeDeployAudits,
  sanitizeDeployAuditResult,
  sanitizeDeployAuditCoverage,
  UNSTATED_DEPLOY_AUDIT_COVERAGE,
  deployAuditAnswerOutcome,
  isJobDeployAudit,
  deployWaitsForAuditJob,
  deployAuditSkipToggleable,
  buildDeployAuditFixDescription,
  DEPLOY_AUDIT_RESULT_SCHEMA,
  type DeployAudit,
  type DeployAuditFinding,
} from './deployAudits.js';
import { isDeployTicketKind } from './index.js';

const f = (severity: DeployAuditFinding['severity']): DeployAuditFinding => ({ severity, title: severity, detail: '' });

describe('deploy audit rules', () => {
  it('blocks on findings at or above blockAt; report-only never blocks', () => {
    const findings = [f('low'), f('high'), f('medium')];
    expect(blockingDeployAuditFindings('high', findings).map((x) => x.severity)).toEqual(['high']);
    expect(blockingDeployAuditFindings('medium', findings).map((x) => x.severity)).toEqual(['high', 'medium']);
    expect(blockingDeployAuditFindings(null, findings)).toEqual([]);
  });

  it('an audit that could not run blocks unless it is report only', () => {
    expect(deployAuditOutcomeBlocks({ outcome: 'error', blockAt: 'high' })).toBe(true);
    expect(deployAuditOutcomeBlocks({ outcome: 'error', blockAt: null })).toBe(false);
    expect(deployAuditOutcomeBlocks({ outcome: 'blocked', blockAt: 'high' })).toBe(true);
    expect(deployAuditOutcomeBlocks({ outcome: 'passed', blockAt: 'high' })).toBe(false);
  });

  it('scopes audits to environments and defaults to the enabled ones', () => {
    const audits = [
      { id: 'a', enabled: true }, { id: 'b', enabled: false }, { id: 'c', enabled: true, environmentIds: ['prod'] },
    ] as DeployAudit[];
    expect(deployAuditsForEnvironment(audits, 'stg').map((a) => a.id)).toEqual(['a', 'b']);
    expect(defaultDeployAuditIds(audits, 'prod')).toEqual(['a', 'c']);
  });

  describe('cooldown', () => {
    const H = 3_600_000;
    const run = (outcome: 'passed' | 'blocked' | 'error', finishedAt: number) => ({ auditId: 'a', outcome, finishedAt });
    const history = [
      { commitSha: 'blocked-sha', audits: [run('blocked', 30 * H)] },
      { commitSha: 'pass-new', audits: [run('passed', 20 * H)] },
      { commitSha: 'pass-old', audits: [run('passed', 10 * H)] },
      { commitSha: 'other', audits: [{ auditId: 'b', outcome: 'passed' as const, finishedAt: 40 * H }] },
    ];

    it('counts only passes of that audit, in any environment, the latest one', () => {
      expect(lastDeployAuditPass(history, 'a')).toEqual({ finishedAt: 20 * H, commitSha: 'pass-new' });
      expect(lastDeployAuditPass(history, 'z')).toBeNull();
      expect(lastDeployAuditPass(undefined, 'a')).toBeNull();
    });

    it('a pass vouches only for what it read: a stated coverage must be complete, and an old whole-project pass (an inline skim) never counts', () => {
      const legacySkim = [{ commitSha: 'skim', audits: [{ auditId: 'a', outcome: 'passed' as const, finishedAt: 50 * H, scope: 'project' as const }] }, ...history];
      expect(lastDeployAuditPass(legacySkim, 'a')).toEqual({ finishedAt: 20 * H, commitSha: 'pass-new' });
      const legacyChanges = [{ commitSha: 'diff', audits: [{ auditId: 'a', outcome: 'passed' as const, finishedAt: 50 * H, scope: 'changes' as const }] }];
      expect(lastDeployAuditPass(legacyChanges, 'a')).toEqual({ finishedAt: 50 * H, commitSha: 'diff' });
      const jobPass = [{ commitSha: 'job', audits: [{ auditId: 'a', outcome: 'passed' as const, finishedAt: 50 * H, scope: 'project' as const, coverage: { complete: true, notReviewed: null } }] }];
      expect(lastDeployAuditPass(jobPass, 'a')).toEqual({ finishedAt: 50 * H, commitSha: 'job' });
      const partial = [{ commitSha: 'part', audits: [{ auditId: 'a', outcome: 'passed' as const, finishedAt: 50 * H, scope: 'changes' as const, coverage: { complete: false, notReviewed: 'src/billing' } }] }];
      expect(lastDeployAuditPass(partial, 'a')).toBeNull();
      expect(deployAuditCooldown({ id: 'a', cooldownHours: 120 }, legacySkim.slice(0, 1), 51 * H)).toBeNull();
    });

    it('cools down until cooldownHours after the last pass', () => {
      const audit = { id: 'a', cooldownHours: 72 };
      expect(deployAuditCooldown(audit, history, 21 * H)).toEqual({ passedAt: 20 * H, dueAt: 92 * H });
      expect(deployAuditCooldown(audit, history, 92 * H)).toBeNull();
      expect(deployAuditCooldown({ id: 'a' }, history, 21 * H)).toBeNull();
      expect(deployAuditCooldown({ id: 'z', cooldownHours: 72 }, history, 21 * H)).toBeNull();
    });

    it('leaves a cooling audit out of the defaults only when given the history', () => {
      const audits = [{ id: 'a', enabled: true, cooldownHours: 72 }, { id: 'c', enabled: true }] as DeployAudit[];
      expect(defaultDeployAuditIds(audits, 'stg', { history, now: 21 * H })).toEqual(['c']);
      expect(defaultDeployAuditIds(audits, 'stg', { history, now: 100 * H })).toEqual(['a', 'c']);
      expect(defaultDeployAuditIds(audits, 'stg')).toEqual(['a', 'c']);
    });

    it('stores whole hours, 1 up to a year', () => {
      expect(normalizeDeployAuditCooldownHours(72)).toBe(72);
      expect(normalizeDeployAuditCooldownHours(1.6)).toBe(2);
      expect(normalizeDeployAuditCooldownHours(0)).toBeUndefined();
      expect(normalizeDeployAuditCooldownHours(-3)).toBeUndefined();
      expect(normalizeDeployAuditCooldownHours('72')).toBeUndefined();
      expect(normalizeDeployAuditCooldownHours(1e9)).toBe(24 * 365);
      const [kept] = normalizeDeployAudits([{ id: 'a', name: 'A', kind: 'security', instructions: 'x', cooldownHours: 72 }], ['stg'], () => 'm');
      expect(kept.cooldownHours).toBe(72);
      const [none] = normalizeDeployAudits([{ id: 'a', name: 'A', kind: 'security', instructions: 'x', cooldownHours: 0 }], ['stg'], () => 'm');
      expect(none).not.toHaveProperty('cooldownHours');
    });
  });

  it('closes out a finished run: queued → skipped, running → cancelled', () => {
    const out = closeOutDeployAudits([
      { auditId: 'a', name: 'A', kind: 'security', blockAt: null, scope: 'changes', outcome: 'passed' },
      { auditId: 'b', name: 'B', kind: 'security', blockAt: null, scope: 'changes', outcome: 'running', terminalId: 't' },
      { auditId: 'c', name: 'C', kind: 'security', blockAt: null, scope: 'changes', outcome: 'queued' },
    ], 99);
    expect(out!.map((a) => [a.outcome, a.terminalId ?? null])).toEqual([['passed', null], ['cancelled', null], ['skipped', null]]);
    expect(out![1].finishedAt).toBe(99);
    expect(closeOutDeployAudits(undefined, 1)).toBeUndefined();
  });

  it('lets a person untick an audit, or tick it back, only while the run has not reached it', () => {
    const by = { userId: 'u1', userName: 'Ana' };
    const run = (phase: string, outcomes: [string, boolean?][], outcome = 'running') => ({
      outcome, phase,
      audits: outcomes.map(([o, byPerson], i) => ({ auditId: `a${i}`, outcome: o as 'queued', skippedBy: byPerson ? by : null })),
    });
    // Tests running: every audit is ahead.
    expect(deployAuditSkipToggleable(run('testing', [['queued'], ['queued']]), 'a0')).toBe(true);
    expect(deployAuditSkipToggleable(run('testing', [['skipped', true], ['queued']]), 'a0')).toBe(true);
    // Auditing: the running one and those before it are reached; later ones are not.
    const auditing = run('auditing', [['passed'], ['running'], ['queued'], ['skipped', true]]);
    expect(['a0', 'a1', 'a2', 'a3'].map((id) => deployAuditSkipToggleable(auditing, id))).toEqual([false, false, true, true]);
    // An unticked audit the phase already walked past cannot come back.
    expect(deployAuditSkipToggleable(run('auditing', [['skipped', true], ['running']]), 'a0')).toBe(false);
    // Skipped because the run ended, not by a person; deploy phase; ended run; unknown id.
    expect(deployAuditSkipToggleable(run('testing', [['skipped']]), 'a0')).toBe(false);
    expect(deployAuditSkipToggleable(run('deploying', [['skipped', true]]), 'a0')).toBe(false);
    expect(deployAuditSkipToggleable(run('testing', [['queued']], 'cancelled'), 'a0')).toBe(false);
    expect(deployAuditSkipToggleable(run('testing', [['queued']]), 'nope')).toBe(false);
  });

  it('sanitizes an answer: unknown severities dropped, most severe first, null fields omitted', () => {
    expect(sanitizeDeployAuditResult({
      summary: ' s ',
      findings: [
        { severity: 'low', title: 'l', detail: 'd', file: null, line: null, fix: null },
        { severity: 'nope', title: 'x', detail: 'y' },
        { severity: 'critical', title: 'c', detail: 'd', file: 'a.ts', line: 4, fix: 'do' },
      ],
    })).toEqual({
      summary: 's',
      findings: [
        { severity: 'critical', title: 'c', detail: 'd', file: 'a.ts', line: 4, fix: 'do' },
        { severity: 'low', title: 'l', detail: 'd' },
      ],
      // It did not say what it covered: not complete.
      coverage: UNSTATED_DEPLOY_AUDIT_COVERAGE,
    });
    expect(sanitizeDeployAuditResult('nope')).toBeNull();
    expect(sanitizeDeployAuditResult({})).toBeNull();
  });

  it('keeps only https skill URLs', () => {
    expect(normalizeDeployAuditSkillUrl(' https://github.com/cloudflare/security-audit-skill.git/ ')).toBe('https://github.com/cloudflare/security-audit-skill');
    expect(normalizeDeployAuditSkillUrl('http://github.com/x/y')).toBeNull();
    expect(normalizeDeployAuditSkillUrl('ext::sh -c evil')).toBeNull();
    expect(normalizeDeployAuditSkillUrl('https://u:p@example.com/x/y')).toBeNull();
  });

  it('normalizes stored audits', () => {
    let n = 0;
    const out = normalizeDeployAudits([
      { id: 'daud_1', name: ' Sec ', kind: 'security', instructions: ' go ', skillUrl: 'https://github.com/a/b', skillName: ' s ', scope: 'project', blockAt: 'high', environmentIds: ['e1', 'gone'], enabled: false },
      { id: 'daud_1', name: 'dup', kind: 'custom', instructions: 'x' },
      { name: '', kind: 'weird', instructions: '' },
      { name: 'Perf', kind: 'performance', instructions: 'p', skillUrl: 'ftp://x', blockAt: 'bogus' },
      { name: 'Only gone', kind: 'custom', instructions: 'x', environmentIds: ['gone'] },
      { name: 'Bad skill only', kind: 'custom', instructions: '', skillUrl: 'git@github.com:x/y' },
    ], ['e1'], () => `daud_new${++n}`);
    expect(out).toEqual([
      { id: 'daud_1', name: 'Sec', kind: 'security', instructions: 'go', skillUrl: 'https://github.com/a/b', skillName: 's', scope: 'project', blockAt: 'high', environmentIds: ['e1'], enabled: false },
      { id: 'daud_new1', name: 'Perf', kind: 'performance', instructions: 'p', scope: 'changes', blockAt: null, enabled: true },
    ]);
  });

  it('generates a security preset that follows the Cloudflare skill and blocks on high', () => {
    expect(deployAuditPreset('security')).toMatchObject({ name: 'Security', skillUrl: 'https://github.com/cloudflare/security-audit-skill', blockAt: 'high' });
    expect(deployAuditPreset('performance').blockAt).toBeNull();
  });

  it('accepts an audit ticket kind', () => {
    expect(isDeployTicketKind('audit:daud_x1')).toBe(true);
    expect(isDeployTicketKind('fix')).toBe(true);
    expect(isDeployTicketKind('audit:../../x')).toBe(false);
    expect(isDeployTicketKind('other')).toBe(false);
  });
});

describe('deploy audit coverage and job audits', () => {
  it('reads only an explicit complete:true as complete', () => {
    expect(sanitizeDeployAuditCoverage({ complete: true, notReviewed: 'ignored' })).toEqual({ complete: true, notReviewed: null });
    expect(sanitizeDeployAuditCoverage({ complete: false, notReviewed: ' the Node apps ' })).toEqual({ complete: false, notReviewed: 'the Node apps' });
    expect(sanitizeDeployAuditCoverage(undefined)).toEqual(UNSTATED_DEPLOY_AUDIT_COVERAGE);
    expect(sanitizeDeployAuditCoverage({ complete: 'yes' })).toEqual(UNSTATED_DEPLOY_AUDIT_COVERAGE);
    expect(sanitizeDeployAuditCoverage({ complete: false })).toEqual(UNSTATED_DEPLOY_AUDIT_COVERAGE);
    expect(sanitizeDeployAuditResult({ summary: 's', findings: [] })?.coverage).toEqual(UNSTATED_DEPLOY_AUDIT_COVERAGE);
  });

  it('decides passed / blocked / incomplete from findings and coverage, never from the model', () => {
    const complete = { complete: true, notReviewed: null };
    const partial = { complete: false, notReviewed: 'most of it' };
    const high = [{ severity: 'high' as const, title: 't', detail: 'd' }];
    const low = [{ severity: 'low' as const, title: 't', detail: 'd' }];
    expect(deployAuditAnswerOutcome('high', { findings: [], coverage: complete })).toBe('passed');
    expect(deployAuditAnswerOutcome('high', { findings: low, coverage: complete })).toBe('passed');
    expect(deployAuditAnswerOutcome('high', { findings: [], coverage: partial })).toBe('incomplete');
    expect(deployAuditAnswerOutcome('high', { findings: high, coverage: partial })).toBe('blocked');
    expect(deployAuditAnswerOutcome(null, { findings: high, coverage: partial })).toBe('incomplete');
  });

  it('an incomplete audit blocks like one that could not answer — unless report only', () => {
    expect(deployAuditOutcomeBlocks({ outcome: 'incomplete', blockAt: 'high' })).toBe(true);
    expect(deployAuditOutcomeBlocks({ outcome: 'incomplete', blockAt: null })).toBe(false);
  });

  it('an incomplete audit is not a pass: no cooldown, no review base', () => {
    const history = [{ commitSha: 'c1', audits: [{ auditId: 'a', outcome: 'incomplete' as const, finishedAt: 5 }] }];
    expect(lastDeployAuditPass(history, 'a')).toBeNull();
  });

  it('closing a run out leaves a job\'s audit running, cancels an inline one, skips the queued', () => {
    const base = { name: 'S', kind: 'security' as const, blockAt: null, scope: 'project' as const };
    const closed = closeOutDeployAudits([
      { ...base, auditId: 'job', outcome: 'running', jobId: 'job1' },
      { ...base, auditId: 'inline', outcome: 'running', terminalId: 't1' },
      { ...base, auditId: 'later', outcome: 'queued' },
    ], 99)!;
    expect(closed.map((a) => a.outcome)).toEqual(['running', 'cancelled', 'skipped']);
    expect(isJobDeployAudit(closed[0]!)).toBe(true);
    expect(deployWaitsForAuditJob({ jobId: 'job1', blockAt: 'high' })).toBe(true);
    expect(deployWaitsForAuditJob({ jobId: 'job1', blockAt: null })).toBe(false);
    expect(deployWaitsForAuditJob({ jobId: null, blockAt: 'high' })).toBe(false);
  });

  it('a fix brief for an audit with no verdict says the audit stopped the deploy, not the code', () => {
    const brief = buildDeployAuditFixDescription({ environmentName: 'staging' }, {
      name: 'Security', blockAt: 'high', findings: [], summary: 'Read the newest changes only.', outcome: 'incomplete',
      coverage: { complete: false, notReviewed: 'the api/ v2 controllers' },
    });
    expect(brief).toContain('The Security audit did not review all of the code — not reviewed: the api/ v2 controllers');
    expect(brief).toContain('Nothing it read was found at or above the level that blocks.');
    expect(brief).not.toContain('Findings:');
    const errored = buildDeployAuditFixDescription({ environmentName: 'staging' }, { name: 'Security', blockAt: 'high', findings: [], outcome: 'error', error: 'timed out' });
    expect(errored).toContain('could not run (timed out)');
  });

  it('the result schema requires coverage, strict-mode shaped', () => {
    expect(DEPLOY_AUDIT_RESULT_SCHEMA.required).toEqual(['summary', 'findings', 'coverage']);
    expect(DEPLOY_AUDIT_RESULT_SCHEMA.properties.coverage.required).toEqual(['complete', 'notReviewed']);
    expect(DEPLOY_AUDIT_RESULT_SCHEMA.properties.coverage.additionalProperties).toBe(false);
  });
});
