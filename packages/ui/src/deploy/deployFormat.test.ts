import { describe, it, expect } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import {
  deployStartedBy,
  scheduledDeployCountdown,
  scheduledDeployDueLabel,
  buildDeployFailureDescription,
  buildFixFailureDescription,
  isDeployCommandFailure,
  deployPhaseDurationMs,
  showsPhaseBreakdown,
  testPhaseDurationMs,
  buildImproveTestOutputDescription,
  assessTestOutput,
  TEST_OUTPUT_BASE_LINES,
  TEST_OUTPUT_LINES_PER_FAILURE,
  defaultTabFor,
  deployDurationMs,
  deployRelativeTime,
  deployTicketCount,
  formatDeployDuration,
  hasTestPhase,
  hasAuditPhase,
  endedInAudits,
  deployFailureLabel,
  auditPhaseDurationMs,
  upsertDeployRecord,
} from './deployFormat';

const rec = (over: Partial<DeployRecord> = {}): DeployRecord => ({
  id: 'd1', projectId: 'p1', environmentId: 'e1', environmentName: 'prod', branch: 'main',
  command: './deploy.sh', startedAt: 1_000, outcome: 'success', finishedAt: 2_000, ...over,
});

describe('hasTestPhase', () => {
  it('is false only for an explicitly skipped test phase', () => {
    expect(hasTestPhase(null)).toBe(false);
    expect(hasTestPhase(rec({ testOutcome: 'skipped' }))).toBe(false);
    expect(hasTestPhase(rec())).toBe(true);                          // still running / pre-feature
    expect(hasTestPhase(rec({ testOutcome: 'passed' }))).toBe(true);
    expect(hasTestPhase(rec({ testOutcome: 'failed' }))).toBe(true);
  });
});

describe('isDeployCommandFailure', () => {
  it('holds only for a finished run whose deploy command itself failed', () => {
    expect(isDeployCommandFailure(rec({ outcome: 'failure', exitCode: 1, testOutcome: 'passed' }))).toBe(true);
    expect(isDeployCommandFailure(rec({ outcome: 'failure', exitCode: 1, testOutcome: 'skipped' }))).toBe(true);
    expect(isDeployCommandFailure(rec({ outcome: 'failure', exitCode: 1 }))).toBe(true); // pre-test-phase record
  });

  it('excludes test-gated, interrupted, cancelled, running and successful runs', () => {
    // The deploy command never ran — the Tests tab owns that ticket.
    expect(isDeployCommandFailure(rec({ outcome: 'failure', testOutcome: 'failed' }))).toBe(false);
    // A server restart lost the PTY: no exit, no output, nothing to fix in the project.
    expect(isDeployCommandFailure(rec({ outcome: 'failure', exitCode: null, interrupted: true }))).toBe(false);
    expect(isDeployCommandFailure(rec({ outcome: 'cancelled' }))).toBe(false);
    expect(isDeployCommandFailure(rec({ outcome: 'running' }))).toBe(false);
    expect(isDeployCommandFailure(rec({ outcome: 'success' }))).toBe(false);
  });
});

describe('buildDeployFailureDescription', () => {
  it('names what ran, where, against what, and carries the output verbatim', () => {
    const text = buildDeployFailureDescription(rec({
      outcome: 'failure', exitCode: 1, commitSha: 'abc123',
      command: 'bash infra/runhq-deploy.sh',
      logTail: "ERROR: checked out 'HEAD', but the 'production' environment deploys 'main'.",
    }));
    expect(text).toContain('deploying `main` to prod (exit 1)');
    expect(text).toContain('Command: `bash infra/runhq-deploy.sh`');
    expect(text).toContain('Commit: abc123');
    expect(text).toContain("```\nERROR: checked out 'HEAD', but the 'production' environment deploys 'main'.\n```");
  });

  it('says no output was captured rather than leaving an empty fence', () => {
    const text = buildDeployFailureDescription(rec({ outcome: 'failure', exitCode: 2, logTail: null }));
    expect(text).toContain('No deploy output was captured.');
    expect(text).not.toContain('```');
    expect(text).not.toContain('Commit:');
  });
});

describe('defaultTabFor', () => {
  it('follows a running deploy to the tab its terminal renders on', () => {
    expect(defaultTabFor(rec({ outcome: 'running', phase: 'testing' }))).toBe('tests');
    expect(defaultTabFor(rec({ outcome: 'running', phase: 'deploying' }))).toBe('deploy');
    // A legacy record with no phase still has a live terminal on the deploy tab.
    expect(defaultTabFor(rec({ outcome: 'running' }))).toBe('deploy');
  });

  it('opens a finished run on Tests only when the tests themselves blocked it', () => {
    expect(defaultTabFor(rec({ outcome: 'failure', testOutcome: 'failed' }))).toBe('tests');
    // Tests passed but the DEPLOY command failed — the deploy log is the story.
    expect(defaultTabFor(rec({ outcome: 'failure', testOutcome: 'passed' }))).toBe('deploy');
    expect(defaultTabFor(rec({ outcome: 'success', testOutcome: 'passed' }))).toBe('deploy');
  });

  it('opens a run stopped during its tests on Tests — the only output it has', () => {
    expect(defaultTabFor(rec({ outcome: 'cancelled', phase: 'testing', testLogTail: 'FAIL a' }))).toBe('tests');
    expect(defaultTabFor(rec({ outcome: 'failure', interrupted: true, phase: 'testing' }))).toBe('tests');
    // Stopped once the deploy command was running — its log is on Deploy.
    expect(defaultTabFor(rec({ outcome: 'cancelled', phase: 'deploying', testOutcome: 'passed' }))).toBe('deploy');
  });
});

describe('deployFailureLabel', () => {
  const audit = { auditId: 'a1', name: 'Security', outcome: 'blocked', blockAt: 'high' } as unknown as NonNullable<DeployRecord['audits']>[number];
  it('names the part of the run that failed', () => {
    expect(deployFailureLabel(rec({ outcome: 'failure', testOutcome: 'failed', phase: 'testing' }))).toBe('Tests failed');
    expect(deployFailureLabel(rec({ outcome: 'failure', phase: 'testing' }))).toBe('Tests failed'); // halted mid-tests
    expect(deployFailureLabel(rec({ outcome: 'failure', testOutcome: 'passed', phase: 'auditing', audits: [audit] }))).toBe('Audit failed');
    expect(deployFailureLabel(rec({ outcome: 'failure', testOutcome: 'passed', phase: 'deploying' }))).toBe('Deploy failed');
    expect(deployFailureLabel(rec({ outcome: 'failure', testOutcome: 'skipped', phase: 'deploying' }))).toBe('Deploy failed');
    expect(deployFailureLabel(rec({ outcome: 'failure' }))).toBe('Deploy failed'); // pre-phase record
  });
  it('says an audit that stopped the deploy without reviewing everything is incomplete, not failed', () => {
    const incomplete = { ...audit, outcome: 'incomplete' } as typeof audit;
    const base = { outcome: 'failure', testOutcome: 'passed', phase: 'auditing' } as const;
    expect(deployFailureLabel(rec({ ...base, audits: [incomplete] }))).toBe('Audit incomplete');
    // Findings that block are a failure, whatever else was incomplete.
    expect(deployFailureLabel(rec({ ...base, audits: [incomplete, { ...audit, auditId: 'a2' }] }))).toBe('Audit failed');
    // A report-only incomplete audit stopped nothing.
    expect(deployFailureLabel(rec({ ...base, audits: [{ ...incomplete, blockAt: null }] }))).toBe('Audit failed');
  });
  it('blames neither phase when a restart cut the run off', () => {
    expect(deployFailureLabel(rec({ outcome: 'failure', interrupted: true, phase: 'deploying' }))).toBe('Interrupted');
  });
  it('is null for runs that did not fail', () => {
    expect(deployFailureLabel(rec())).toBeNull();
    expect(deployFailureLabel(rec({ outcome: 'cancelled' }))).toBeNull();
    expect(deployFailureLabel(rec({ outcome: 'running', finishedAt: null }))).toBeNull();
  });
});

describe('formatDeployDuration', () => {
  it('scales the unit to what an operator reasons about', () => {
    expect(formatDeployDuration(0)).toBe('1s');          // never "0s"
    expect(formatDeployDuration(45_000)).toBe('45s');
    expect(formatDeployDuration(60_000)).toBe('1m');
    expect(formatDeployDuration(95_000)).toBe('1m 35s');
    expect(formatDeployDuration(3_600_000)).toBe('1h');
    expect(formatDeployDuration(5_400_000)).toBe('1h 30m');
  });
});

describe('deployDurationMs', () => {
  it('measures a running deploy against the caller’s clock', () => {
    expect(deployDurationMs(rec({ outcome: 'running', startedAt: 1_000 }), 4_000)).toBe(3_000);
  });

  it('refuses to invent a duration it never measured', () => {
    // An interrupted run's finishedAt is when the reaper noticed, not when it stopped.
    expect(deployDurationMs(rec({ interrupted: true }), 9_000)).toBeNull();
    expect(deployDurationMs(rec({ finishedAt: null }), 9_000)).toBeNull();
    expect(deployDurationMs(rec({ finishedAt: 500 }), 9_000)).toBeNull(); // clock ran backwards
    expect(deployDurationMs(rec({ startedAt: NaN }), 9_000)).toBeNull();
  });
});

describe('testPhaseDurationMs', () => {
  it('spans the run start to the test PTY\u2019s observed exit', () => {
    expect(testPhaseDurationMs(rec({ startedAt: 1_000, testFinishedAt: 42_000 }), 0)).toBe(41_000);
  });

  it('ticks against the caller\u2019s clock while still in the test phase', () => {
    expect(testPhaseDurationMs(rec({ outcome: 'running', phase: 'testing', startedAt: 1_000 }), 6_000)).toBe(5_000);
  });

  it('survives a later orphaning — that exit WAS observed', () => {
    expect(testPhaseDurationMs(rec({ interrupted: true, startedAt: 1_000, testFinishedAt: 3_000 }), 0)).toBe(2_000);
  });

  it('reports nothing for a skipped phase or a record predating per-phase timing', () => {
    expect(testPhaseDurationMs(rec({ testOutcome: 'skipped', testFinishedAt: 5_000 }), 0)).toBeNull();
    expect(testPhaseDurationMs(rec(), 0)).toBeNull();                                  // no testFinishedAt
    expect(testPhaseDurationMs(rec({ startedAt: 9_000, testFinishedAt: 1_000 }), 0)).toBeNull(); // backwards
  });
});

describe('deployPhaseDurationMs', () => {
  it('spans the deploy PTY\u2019s creation to the end of the run', () => {
    expect(deployPhaseDurationMs(rec({ deployStartedAt: 2_000, finishedAt: 8_000 }), 0)).toBe(6_000);
  });

  it('ticks against the caller\u2019s clock while the deploy is running', () => {
    expect(deployPhaseDurationMs(rec({ outcome: 'running', deployStartedAt: 2_000 }), 5_000)).toBe(3_000);
  });

  it('reports nothing when the deploy command never ran, or its exit went unobserved', () => {
    expect(deployPhaseDurationMs(rec({ testOutcome: 'failed' }), 0)).toBeNull();  // gated — no deployStartedAt
    // An interrupted run's finishedAt is the reap time, not the deploy's exit.
    expect(deployPhaseDurationMs(rec({ interrupted: true, deployStartedAt: 2_000, finishedAt: 8_000 }), 0)).toBeNull();
    expect(deployPhaseDurationMs(rec({ deployStartedAt: 2_000, finishedAt: null }), 0)).toBeNull();
  });
});

describe('showsPhaseBreakdown', () => {
  it('shows the split only when it says something the total does not', () => {
    // Both phases measured — the total hides which one was slow.
    expect(showsPhaseBreakdown(
      rec({ startedAt: 0, testFinishedAt: 1_000, deployStartedAt: 1_000, finishedAt: 5_000 }), 0,
    )).toBe(true);
    // A measured test phase on a run whose total is unknowable is still worth it.
    expect(showsPhaseBreakdown(
      rec({ interrupted: true, startedAt: 0, testFinishedAt: 1_000 }), 0,
    )).toBe(true);
  });

  it('hides it when the deploy span IS the total, or the test span is', () => {
    // No test phase: the deploy span and the total are the same number.
    expect(showsPhaseBreakdown(
      rec({ testOutcome: 'skipped', startedAt: 0, deployStartedAt: 0, finishedAt: 5_000 }), 0,
    )).toBe(false);
    // Died at the test gate: the test span and the total are the same number.
    expect(showsPhaseBreakdown(
      rec({ outcome: 'failure', testOutcome: 'failed', startedAt: 0, testFinishedAt: 5_000, finishedAt: 5_000 }), 0,
    )).toBe(false);
    // Nothing measured at all (a record predating per-phase timing).
    expect(showsPhaseBreakdown(rec({ startedAt: 0, finishedAt: 5_000 }), 0)).toBe(false);
  });
});

describe('deployRelativeTime', () => {
  it('coarsens with distance and never reads as the future', () => {
    const now = 1_000_000_000;
    expect(deployRelativeTime(now + 5_000, now)).toBe('just now');
    expect(deployRelativeTime(now - 30_000, now)).toBe('30s ago');
    expect(deployRelativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(deployRelativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(deployRelativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    expect(deployRelativeTime(now - 60 * 86_400_000, now)).toBe('2mo ago');
    expect(deployRelativeTime(NaN, now)).toBe('');
  });
});

describe('upsertDeployRecord', () => {
  it('replaces a same-id entry and keeps the list most-recent-first', () => {
    const older = rec({ id: 'a', startedAt: 1_000 });
    const newer = rec({ id: 'b', startedAt: 5_000 });
    const list = upsertDeployRecord([older], newer);
    expect(list.map((r) => r.id)).toEqual(['b', 'a']);

    const updated = upsertDeployRecord(list, rec({ id: 'a', startedAt: 1_000, outcome: 'failure' }));
    expect(updated).toHaveLength(2);
    expect(updated.find((r) => r.id === 'a')?.outcome).toBe('failure');
  });
});

describe('deployTicketCount', () => {
  it('prefers the richer snapshot but falls back to the id list', () => {
    expect(deployTicketCount(rec())).toBe(0);
    expect(deployTicketCount(rec({ updatedTaskIds: ['x', 'y'] }))).toBe(2);
    expect(deployTicketCount(rec({
      updatedTaskIds: ['x', 'y'],
      updatedTasks: [{ canonicalTaskId: 'x', todoId: 't', title: 'T' }],
    }))).toBe(1);
  });
});

describe('ticket bodies', () => {
  it('hands the agent the summary, the failing tests and the raw log', () => {
    const body = buildFixFailureDescription(rec({
      testReport: {
        summary: '2 failed', parseConfidence: 'high',
        failingTests: [{ name: 'renders', file: 'a.test.ts', error: 'boom' }],
      },
      testLogTail: 'FAIL a.test.ts',
    }));
    expect(body).toContain('blocking the deploy to prod');
    expect(body).toContain('2 failed');
    expect(body).toContain('- renders (a.test.ts): boom');
    expect(body).toContain('FAIL a.test.ts');
  });

  it('says a stopped run was stopped, not that its suite failed', () => {
    const body = buildFixFailureDescription(rec({ outcome: 'cancelled', phase: 'testing', testLogTail: 'FAIL a.test.ts' }));
    expect(body).toContain('was stopped partway');
    expect(body).not.toContain('test command failed');
    expect(body).toContain('FAIL a.test.ts');
  });

  it('omits sections it has no data for rather than emitting empty headings', () => {
    const body = buildFixFailureDescription(rec());
    expect(body).toContain('blocking the deploy to prod');
    expect(body).not.toContain('Failing tests:');
    expect(body).not.toContain('Test output (tail):');
  });

  it('spells out the target format and carries the command and current log as evidence', () => {
    const body = buildImproveTestOutputDescription(rec({ testOutcome: 'passed', testCommand: 'composer test', testLogTail: 'noise' }));
    expect(body).toContain('composer test');
    expect(body).toContain('progress indicator');
    expect(body).toContain('Never one line per passing test');
    expect(body).toContain('For each failure, in full');
    expect(body).toContain('summary line');
    expect(body).toContain('noise');
  });

  it('says what is wrong with the output now, when the rule found something', () => {
    const body = buildImproveTestOutputDescription(rec({ testOutcome: 'passed', testOutputLines: 1284, testLogTail: 'PASS a' }));
    expect(body).toContain("What's wrong with it now:");
    expect(body).toContain('It printed 1,284 lines, where about 100 would do');
    const fine = buildImproveTestOutputDescription(rec({ testOutcome: 'passed', testOutputLines: 12, testLogTail: 'ok' }));
    expect(fine).not.toContain("What's wrong with it now:");
  });
});

describe('assessTestOutput', () => {
  const failed = (over: Partial<DeployRecord> = {}) => rec({
    outcome: 'failure', testOutcome: 'failed', testLogTail: 'FAIL a',
    testReport: { summary: '1 failed', parseConfidence: 'high', failingTests: [{ name: 'adds', error: 'expected 2' }] },
    ...over,
  });

  it('judges nothing while running, without a test phase, or while failures are being analyzed', () => {
    expect(assessTestOutput(rec({ outcome: 'running', phase: 'testing', testOutputLines: 5000 }))).toBeNull();
    expect(assessTestOutput(rec({ testOutcome: 'skipped', testOutputLines: 5000 }))).toBeNull();
    expect(assessTestOutput(failed({ testReportPending: true, testOutputLines: 5000 }))).toBeNull();
  });

  it('flags a passing run that printed past the base budget, and only past it', () => {
    expect(assessTestOutput(rec({ testOutcome: 'passed', testOutputLines: TEST_OUTPUT_BASE_LINES }))).toBeNull();
    expect(assessTestOutput(rec({ testOutcome: 'passed', testOutputLines: TEST_OUTPUT_BASE_LINES + 1 }))).toEqual({
      tooLong: { lines: TEST_OUTPUT_BASE_LINES + 1, budget: TEST_OUTPUT_BASE_LINES },
      lacksFailureDetail: false,
    });
  });

  it('grows the budget with each identified failure', () => {
    const budget = TEST_OUTPUT_BASE_LINES + TEST_OUTPUT_LINES_PER_FAILURE;
    expect(assessTestOutput(failed({ testOutputLines: budget }))).toBeNull();
    expect(assessTestOutput(failed({ testOutputLines: budget + 1 }))?.tooLong).toEqual({ lines: budget + 1, budget });
  });

  it('flags a stopped run that had already printed too much', () => {
    expect(assessTestOutput(rec({ outcome: 'cancelled', phase: 'testing', testOutputLines: 900 }))?.tooLong?.lines).toBe(900);
  });

  it('ignores records from before line counts were kept', () => {
    expect(assessTestOutput(rec({ testOutcome: 'passed' }))).toBeNull();
  });

  it('flags a failure whose output did not name its failing tests', () => {
    expect(assessTestOutput(failed({ testReport: { summary: '?', parseConfidence: 'low', failingTests: [] } }))?.lacksFailureDetail).toBe(true);
    expect(assessTestOutput(failed({ testReport: { summary: '?', parseConfidence: 'high', failingTests: [] } }))?.lacksFailureDetail).toBe(true);
    expect(assessTestOutput(failed({ testLogTail: null, testReport: null }))?.lacksFailureDetail).toBe(true);
  });

  it('passes no verdict on a failure whose analysis never ran', () => {
    expect(assessTestOutput(failed({ testReport: null }))).toBeNull();
  });
});

describe('deployStartedBy', () => {
  const rec = (over: Partial<DeployRecord>) => ({ triggeredByUserName: 'Kai', ...over }) as DeployRecord;
  it('names the person, the merges an auto-deploy carried, or the test fix it redeploys', () => {
    expect(deployStartedBy(rec({}))).toBe('Kai');
    expect(deployStartedBy(rec({ automatic: { landings: 2, branches: [], firstLandedAt: 0 } }))).toBe('Auto-deploy · 2 merges');
    expect(deployStartedBy(rec({ automatic: { landings: 1, branches: [], firstLandedAt: 0, testFix: true } }))).toBe('Redeploy after fix · 1 merge');
  });
});

describe('scheduled deploy note', () => {
  it('counts down coarsely', () => {
    const now = 1_000_000;
    expect(scheduledDeployCountdown(now - 1, now)).toBe('any moment');
    expect(scheduledDeployCountdown(now + 42 * 60_000, now)).toBe('in 42m');
    expect(scheduledDeployCountdown(now + 65 * 60_000, now)).toBe('in 1h 5m');
  });

  it('names the time today, and the weekday too when it is not today', () => {
    const now = new Date(2026, 10, 2, 9, 0).getTime();
    const today = new Date(2026, 10, 2, 15, 40).getTime();
    const tomorrow = new Date(2026, 10, 3, 15, 40).getTime();
    const time = new Date(today).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(scheduledDeployDueLabel(today, now)).toBe(time);
    expect(scheduledDeployDueLabel(tomorrow, now)).toBe(
      `${new Date(tomorrow).toLocaleDateString([], { weekday: 'short' })} ${time}`,
    );
  });
});

describe('the audit phase', () => {
  const audit = (over: Record<string, unknown> = {}) => ({
    auditId: 'a', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'passed', ...over,
  }) as NonNullable<DeployRecord['audits']>[number];

  it('opens a running audit phase, and a run that ended in it, on Audits', () => {
    expect(defaultTabFor(rec({ outcome: 'running', phase: 'auditing', audits: [audit({ outcome: 'running' })] }))).toBe('audits');
    expect(defaultTabFor(rec({ outcome: 'failure', phase: 'auditing', audits: [audit({ outcome: 'blocked' })] }))).toBe('audits');
    expect(defaultTabFor(rec({ outcome: 'cancelled', phase: 'auditing', audits: [audit({ outcome: 'cancelled' })] }))).toBe('audits');
    // Audits passed, the deploy command failed: its log is what matters.
    expect(defaultTabFor(rec({ outcome: 'failure', phase: 'deploying', testOutcome: 'passed', audits: [audit()] }))).toBe('deploy');
    // A report-only audit that could not run did not end the run.
    expect(endedInAudits(rec({ outcome: 'success', phase: 'deploying', audits: [audit({ outcome: 'error', blockAt: null })] }))).toBe(false);
    expect(hasAuditPhase(rec({ audits: [audit()] }))).toBe(true);
    expect(hasAuditPhase(rec())).toBe(false);
  });

  it('times the audit phase from the first audit start to the last end', () => {
    const r = rec({ audits: [audit({ startedAt: 100, finishedAt: 400 }), audit({ startedAt: 400, finishedAt: 1_000 }), audit({ outcome: 'skipped' })] });
    expect(auditPhaseDurationMs(r, 0)).toBe(900);
    const live = rec({ outcome: 'running', audits: [audit({ outcome: 'running', startedAt: 100 })] });
    expect(auditPhaseDurationMs(live, 600)).toBe(500);
    expect(auditPhaseDurationMs(rec(), 0)).toBeNull();
  });

  it('leaves out what the deploy did not wait for: a report-only job, a report after the run ended', () => {
    const reportOnlyJob = audit({ blockAt: null, jobId: 'job_1', startedAt: 100, finishedAt: 50_000, reportedAt: 50_000 });
    expect(auditPhaseDurationMs(rec({ audits: [reportOnlyJob] }), 0)).toBeNull();
    expect(auditPhaseDurationMs(rec({ audits: [audit({ startedAt: 100, finishedAt: 400 }), reportOnlyJob] }), 0)).toBe(300);
    expect(auditPhaseDurationMs(rec({ outcome: 'running', finishedAt: null, audits: [{ ...reportOnlyJob, outcome: 'running', finishedAt: null }] }), 900)).toBeNull();
    const gatingLate = audit({ blockAt: 'high', jobId: 'job_2', startedAt: 100, finishedAt: 9_000, reportedAt: 9_000 });
    expect(auditPhaseDurationMs(rec({ outcome: 'failure', finishedAt: 2_000, audits: [gatingLate] }), 0)).toBe(1_900);
  });

  it('shows the breakdown when audits and the deploy were both measured', () => {
    expect(showsPhaseBreakdown(rec({
      testOutcome: 'skipped', startedAt: 0, deployStartedAt: 2_000, finishedAt: 5_000,
      audits: [audit({ startedAt: 0, finishedAt: 2_000 })],
    }), 0)).toBe(true);
  });
});
