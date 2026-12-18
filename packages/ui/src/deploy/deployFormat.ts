/**
 * Pure presentation/derivation helpers for the Deploy surface.
 *
 * Renderer-agnostic on purpose: the web Deploy tab (`client/`) and the native
 * Deploy pane (`apps/mobile/`) show the same records, so the rules for "which
 * detail tab does this record open on", "how long did it take", and "what goes
 * in the fix-the-tests ticket" live once, here, rather than being re-derived
 * (and drifting) per platform.
 */
import { deployAuditOutcomeBlocks, deployWaitsForAuditJob, haltedDuringTests, isJobDeployAudit, type DeployRecord } from '@runhq/server-protocol';

/** Which pane of a deploy's detail view is showing. */
export type DeployDetailTab = 'tests' | 'audits' | 'deploy' | 'tickets';

/**
 * Sentinel selection id for the synthetic, pinned "Next deploy" row — a
 * read-only preview of the tickets the next deploy to the selected environment
 * will promote. Not a real {@link DeployRecord}; it lives above deploy history.
 */
export const PENDING_DEPLOY_ID = '__pending__';

/**
 * A record has a real test phase iff its {@link DeployRecord.testOutcome} isn't
 * `'skipped'`: a genuine test run leaves `testOutcome` `undefined` (still
 * running / pre-feature), `'passed'`, or `'failed'`; a force-deployed / no-test
 * run reports `'skipped'`. Drives whether the Tests tab is offered at all.
 */
export const hasTestPhase = (rec: DeployRecord | null): boolean => !!rec && rec.testOutcome !== 'skipped';

/**
 * The tab to land on when a real deploy row is selected. A RUNNING deploy always
 * opens on the tab where its live terminal renders (Tests during the test phase,
 * Deploy during the deploy phase) so the live feed is never hidden. A FINISHED
 * deploy opens on Tests ONLY when the test phase itself failed and blocked the
 * deploy (`testOutcome === 'failed'`) — the failure the operator needs to see.
 * Otherwise it opens on Deploy: a success shows its log, and — critically — a run
 * where tests PASSED but the deploy command FAILED lands on the deploy failure
 * log, not the green "Tests passed" panel. A run halted during its tests (see
 * {@link haltedDuringTests}) also opens on Tests: the deploy command never ran,
 * so the test output is all it has.
 */
export const defaultTabFor = (rec: DeployRecord): DeployDetailTab =>
  rec.outcome === 'running'
    ? rec.phase === 'testing'
      ? 'tests'
      : rec.phase === 'auditing'
        ? 'audits'
        : 'deploy'
    : rec.testOutcome === 'failed' || haltedDuringTests(rec)
      ? 'tests'
      : endedInAudits(rec)
        ? 'audits'
        : 'deploy';

/** The run asked for audits — the Audits tab is offered. */
export const hasAuditPhase = (rec: DeployRecord | null): boolean => !!rec?.audits?.length;

/**
 * The run ended in its audit phase — an audit blocked it, or it was stopped
 * (or cut off) while auditing: the deploy command never ran, so the audits are
 * what it has to show.
 */
export function endedInAudits(rec: DeployRecord): boolean {
  if (rec.outcome === 'running' || !rec.audits?.length) return false;
  if (rec.audits.some((a) => deployAuditOutcomeBlocks(a))) return true;
  return rec.phase === 'auditing';
}

/**
 * What a failed run's badge says — which part of it failed, so "Failed" never
 * stands alone. Null for a run that did not fail.
 *
 * - `Interrupted`: a server restart / shutdown cut it off; its exit says
 *   nothing about the tests or the deploy, so it blames neither.
 * - `Tests failed`: the test command failed (or the run stopped in its tests),
 *   so the deploy command never ran.
 * - `Audit incomplete`: what stopped it is an audit that found nothing that
 *   blocks but did not review everything — no problem was found in the code.
 * - `Audit failed`: an audit blocked it, or it ended while auditing.
 * - `Deploy failed`: the deploy command itself failed.
 */
export function deployFailureLabel(rec: DeployRecord): string | null {
  if (rec.outcome !== 'failure') return null;
  if (rec.interrupted) return 'Interrupted';
  if (rec.testOutcome === 'failed' || haltedDuringTests(rec)) return 'Tests failed';
  if (endedInAudits(rec)) {
    const stoppers = (rec.audits ?? []).filter((a) => deployAuditOutcomeBlocks(a));
    return stoppers.length && stoppers.every((a) => a.outcome === 'incomplete') ? 'Audit incomplete' : 'Audit failed';
  }
  return 'Deploy failed';
}

/**
 * How long the audit phase took: from the first audit's start to the last
 * one's end (elapsed so far while one runs). Null with no audit that started.
 * Only what the deploy waited for counts: a report-only audit done by a job
 * runs beside the deploy, and a job's report that came after the run ended
 * (it stopped waiting) is past the phase — it ends with the run at the latest.
 */
export function auditPhaseDurationMs(rec: DeployRecord, now: number): number | null {
  const started = (rec.audits ?? []).filter((a) =>
    a.startedAt != null && Number.isFinite(a.startedAt) && (!isJobDeployAudit(a) || deployWaitsForAuditJob(a)));
  if (started.length === 0) return null;
  const from = Math.min(...started.map((a) => a.startedAt!));
  const running = started.some((a) => a.outcome === 'running') && rec.outcome === 'running';
  const ends = started.map((a) => a.finishedAt).filter((t): t is number => t != null && Number.isFinite(t));
  const last = running ? now : ends.length ? Math.max(...ends) : null;
  if (last === null) return null;
  const to = !running && rec.finishedAt != null ? Math.min(last, rec.finishedAt) : last;
  const span = to - from;
  return span >= 0 ? span : null;
}

/**
 * {@link haltedDuringTests} and the fix-the-tests write-up live in the
 * protocol: the workspace's "Fix failed deploys" automation hands its jobs the
 * same brief the buttons here do.
 */
export { haltedDuringTests, stoppedWithFailures, buildDeployFailureDescription, buildFixFailureDescription } from '@runhq/server-protocol';

/**
 * Line budget for a test run's output, from what good output contains: a
 * progress indicator redrawn in place (no lines), a short header and summary
 * (`TEST_OUTPUT_BASE_LINES`), and a full write-up of each failure — name,
 * location, assertion, a few stack frames (`TEST_OUTPUT_LINES_PER_FAILURE`).
 * Output beyond that is per-passing-test noise that buries the failures.
 */
export const TEST_OUTPUT_BASE_LINES = 100;
export const TEST_OUTPUT_LINES_PER_FAILURE = 40;

/** What is wrong with a run's test output, judged after the test phase ends. */
export interface TestOutputAssessment {
  /** It printed more than its budget — set when that rule fired. */
  tooLong: { lines: number; budget: number } | null;
  /**
   * The run failed, but its output did not say clearly which tests failed and
   * why: the parser could not pick them out, or there was no output at all.
   */
  lacksFailureDetail: boolean;
}

/**
 * The rule behind "Improve test output". Null when the output is fine or there
 * is nothing to judge yet (still running, failure analysis pending, a record
 * from before line counts were kept, or no test phase at all).
 *
 * - Too long: the whole test phase printed more lines than
 *   {@link TEST_OUTPUT_BASE_LINES} + {@link TEST_OUTPUT_LINES_PER_FAILURE} per
 *   identified failure. Applies to passed, failed and stopped runs alike.
 * - Lacks failure detail: a FAILED run that printed nothing, or whose analysis
 *   could not name its failing tests with confidence. Only a failure can show
 *   this — a passing run that says little still tells the operator all they
 *   need.
 */
export function assessTestOutput(rec: DeployRecord): TestOutputAssessment | null {
  if (rec.outcome === 'running' || !hasTestPhase(rec)) return null;
  const failed = rec.testOutcome === 'failed';
  if (rec.testReportPending) return null;
  // A failed run's report, or a stopped one's (the failures it had by then).
  const failures = rec.testReport?.failingTests.length ?? 0;
  const budget = TEST_OUTPUT_BASE_LINES + TEST_OUTPUT_LINES_PER_FAILURE * failures;
  const lines = rec.testOutputLines;
  const tooLong = typeof lines === 'number' && lines > budget ? { lines, budget } : null;
  // No report means the analysis never ran — no verdict on the output either way.
  const report = rec.testReport;
  const lacksFailureDetail =
    failed && (!rec.testLogTail || (!!report && (report.parseConfidence === 'low' || failures === 0)));
  return tooLong || lacksFailureDetail ? { tooLong, lacksFailureDetail } : null;
}

/** One sentence per finding, for the panel note and the ticket alike. */
export function describeTestOutputProblems(a: TestOutputAssessment): string[] {
  const out: string[] = [];
  if (a.tooLong) {
    out.push(
      `It printed ${a.tooLong.lines.toLocaleString('en-US')} lines, where about ${a.tooLong.budget.toLocaleString('en-US')} would do — ` +
        'passing tests are listed one by one, which buries the failures.',
    );
  }
  if (a.lacksFailureDetail) {
    out.push("When it failed, the output didn't say clearly which tests failed and why.");
  }
  return out;
}

/**
 * The body of the "Improve test output" ticket. Paired with
 * {@link buildFixFailureDescription} so both platforms file identical tickets.
 * The target format is spelled out in full whatever triggered it: compact
 * progress while running, failures in full, a summary at the end.
 */
export const buildImproveTestOutputDescription = (rec: DeployRecord): string => {
  const assessment = assessTestOutput(rec);
  const problems = assessment ? describeTestOutputProblems(assessment) : [];
  return (
    `Before each deploy to ${rec.environmentName}, RunHQ runs the project's tests and shows their output on the Deploy page. ` +
    'Make that output short while the tests pass and specific when they fail.\n\n' +
    (rec.testCommand ? `Test command:\n\n\`\`\`\n${rec.testCommand}\n\`\`\`\n\n` : '') +
    (problems.length ? `What's wrong with it now:\n${problems.map((p) => `- ${p}`).join('\n')}\n\n` : '') +
    'The output should look like this:\n' +
    '1. While tests run: one progress indicator (a progress bar, a dot per test, or a running count redrawn in place). Never one line per passing test.\n' +
    '2. For each failure, in full: the test name, file and line, the assertion or expected-vs-actual, and the stack frames that matter. Failures are the only per-test detail printed.\n' +
    '3. At the end: one summary line with passed / failed / skipped counts and the duration, followed by the names of the failed tests.\n' +
    '4. Every other step in the command (linters, static analysis, builds) stays quiet when it passes and names the file, line and rule when it fails.\n' +
    '5. Any failure still exits non-zero.\n\n' +
    "Use the test tools' own options where they exist (compact / dot / progress reporters, quiet flags) rather than filtering output with custom scripts. " +
    "Don't change which tests run or how the product behaves. " +
    "If the command itself has to change, put it in a script in the repo and say which command the deploy's test step should run, since the command is set in the deploy settings.\n\n" +
    (rec.testLogTail ? `Current output (tail):\n\n\`\`\`\n${rec.testLogTail}\n\`\`\`` : 'No test output was captured.')
  );
};

/**
 * Whether a finished run failed in the DEPLOY command itself — the case the
 * Deploy tab offers a fix ticket for. Excluded, each for its own reason:
 *  - a test-gated failure (`testOutcome === 'failed'`): the deploy command never
 *    ran, and the Tests tab already files the fix-the-tests ticket;
 *  - an interrupted run: the orphan reaper finalized it after a server restart
 *    lost the PTY, so there is no exit and no output — nothing an agent could
 *    act on, only the restart;
 *  - cancelled / successful / running runs, which are not failures.
 */
export const isDeployCommandFailure = (rec: DeployRecord): boolean =>
  rec.outcome === 'failure' && rec.testOutcome !== 'failed' && !rec.interrupted;

/** Coarse "how long ago" label used by the deploy history rows. */
export function deployRelativeTime(ms: number, now: number = Date.now()): string {
  if (!Number.isFinite(ms)) return '';
  const diff = now - ms;
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return `${Math.floor(d / 30)}mo ago`;
}

/**
 * Who started a run, as its history row says it: the person, or — for a run
 * the project started itself after work landed — how many merges it carried.
 */
export function deployStartedBy(rec: DeployRecord): string {
  if (rec.automatic) {
    const n = rec.automatic.landings;
    const merges = `${n} merge${n === 1 ? '' : 's'}`;
    return rec.automatic.testFix ? `Redeploy after fix · ${merges}` : `Auto-deploy · ${merges}`;
  }
  return rec.triggeredByUserName || 'Unknown';
}

/** How long a scheduled deploy has left, coarse: "in 42m", "in 1h 5m", "any moment". */
export function scheduledDeployCountdown(dueAt: number, now: number = Date.now()): string {
  const minutes = Math.ceil((dueAt - now) / 60_000);
  if (minutes <= 0) return 'any moment';
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem ? `in ${hours}h ${rem}m` : `in ${hours}h`;
}

/**
 * When a scheduled deploy runs, in the reader's clock: "3:40 PM", or
 * "Fri 3:40 PM" when it is not today. Beside {@link scheduledDeployCountdown}
 * in the scheduled-deploy note, on the web and in the app.
 */
export function scheduledDeployDueLabel(dueAt: number, now: number = Date.now()): string {
  const due = new Date(dueAt);
  const time = due.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return due.toDateString() === new Date(now).toDateString()
    ? time
    : `${due.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/**
 * Wall-clock span of a deploy, rendered at the granularity an operator reasons
 * about: sub-minute runs in seconds, longer ones in `Xm Ys`, and multi-hour
 * runs in `Xh Ym` (seconds are noise at that scale). Never `0s` — a run that
 * rounds to nothing still took *some* time, so it floors at `1s`.
 */
export function formatDeployDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/**
 * How long the WHOLE run took — tests plus deploy, plus the handover between
 * them. See {@link testPhaseDurationMs} / {@link deployPhaseDurationMs} for the
 * per-phase split. Null when that question has no honest answer:
 *
 * - `running` → elapsed so far, measured against `now` (the caller ticks it).
 * - `interrupted` → the process was killed by a server restart / lost PTY and
 *   its `finishedAt` is merely when the reaper noticed. Reporting that span as
 *   a duration would invent a number nobody measured.
 * - no `finishedAt`, or a clock that ran backwards → unknown.
 */
export function deployDurationMs(rec: DeployRecord, now: number): number | null {
  if (!Number.isFinite(rec.startedAt)) return null;
  if (rec.outcome === 'running') {
    const elapsed = now - rec.startedAt;
    return elapsed >= 0 ? elapsed : null;
  }
  if (rec.interrupted) return null;
  if (rec.finishedAt == null || !Number.isFinite(rec.finishedAt)) return null;
  const span = rec.finishedAt - rec.startedAt;
  return span >= 0 ? span : null;
}

/**
 * How long the TEST phase took — the span an operator is really asking about
 * when they ask "how long do the tests take", separated from the deploy command
 * that follows it. The test phase always runs first, so it starts at the run's
 * `startedAt` and ends at `testFinishedAt` (stamped on the test PTY's exit,
 * whether the tests passed, failed, or were cancelled).
 *
 * Null when there is nothing honest to report: a run with no test phase
 * (`skipped`), a record predating per-phase timing, or a test phase that never
 * reached an observed exit (the orphan reaper killed the run mid-tests — the
 * reaper's `finishedAt` is when it noticed, not when tests stopped). A run
 * still IN the test phase reports its elapsed time against `now`.
 *
 * Note that `interrupted` does NOT void an already-stamped test span: that exit
 * was observed before the run was later orphaned, so the number is real.
 */
export function testPhaseDurationMs(rec: DeployRecord, now: number): number | null {
  if (!Number.isFinite(rec.startedAt)) return null;
  if (rec.testOutcome === 'skipped') return null;
  if (rec.outcome === 'running' && rec.phase === 'testing') {
    const elapsed = now - rec.startedAt;
    return elapsed >= 0 ? elapsed : null;
  }
  if (rec.testFinishedAt == null || !Number.isFinite(rec.testFinishedAt)) return null;
  const span = rec.testFinishedAt - rec.startedAt;
  return span >= 0 ? span : null;
}

/**
 * How long the DEPLOY phase took: `deployStartedAt` (when its PTY was created)
 * until the run ends — the deploy command is always the last thing a run does,
 * so the run's `finishedAt` is also the phase's.
 *
 * Null when the deploy command never ran (tests gated it, or the run was
 * cancelled during tests — `deployStartedAt` is then absent), on records
 * predating per-phase timing, and on an `interrupted` run, whose `finishedAt`
 * is the reap time rather than an observed exit.
 */
export function deployPhaseDurationMs(rec: DeployRecord, now: number): number | null {
  if (rec.deployStartedAt == null || !Number.isFinite(rec.deployStartedAt)) return null;
  if (rec.outcome === 'running') {
    const elapsed = now - rec.deployStartedAt;
    return elapsed >= 0 ? elapsed : null;
  }
  if (rec.interrupted) return null;
  if (rec.finishedAt == null || !Number.isFinite(rec.finishedAt)) return null;
  const span = rec.finishedAt - rec.deployStartedAt;
  return span >= 0 ? span : null;
}

/**
 * Whether a history row's per-phase breakdown says anything its cumulative
 * total doesn't. Without a test phase the deploy span IS the run; and a run that
 * ended in the test phase (tests failed, or were halted) has a test span
 * identical to its total. The one lopsided case worth showing is a measured test
 * phase on a run whose total is unknowable (`interrupted`).
 *
 * Shared so the web history row and the native one hide it on the same rule —
 * "we have the numbers" is not the same question as "the numbers are worth the
 * pixels", and only the latter belongs in a renderer.
 */
export function showsPhaseBreakdown(rec: DeployRecord, now: number): boolean {
  const measured = [
    hasTestPhase(rec) ? testPhaseDurationMs(rec, now) : null,
    auditPhaseDurationMs(rec, now),
    deployPhaseDurationMs(rec, now),
  ].filter((ms) => ms !== null).length;
  if (measured === 0) return false;
  // Two phases measured: the split says how the total divides. One phase on
  // a run whose total is unknowable (`interrupted`): it is the only number.
  return measured >= 2 || deployDurationMs(rec, now) === null;
}

/** Merge a record into a most-recent-first list, replacing any same-id entry. */
export function upsertDeployRecord(list: DeployRecord[], rec: DeployRecord): DeployRecord[] {
  const without = list.filter((r) => r.id !== rec.id);
  return [rec, ...without].sort((a, b) => b.startedAt - a.startedAt);
}

/** How many tickets a history row shipped, preferring the richer snapshot. */
export function deployTicketCount(rec: DeployRecord): number {
  return rec.updatedTasks?.length || rec.updatedTaskIds?.length || 0;
}
