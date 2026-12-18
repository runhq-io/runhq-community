import { describe, it, expect, vi } from 'vitest';
import { PreviewBootReporter } from './PreviewBootReporter.js';

describe('PreviewBootReporter', () => {
  it('happy path: stage ordering, status progression, ok:true', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj1', 'baseline');
    expect(handle).toBeDefined();

    // Stage 1: resolve_branch
    now = 1_000_100;
    handle.stage('resolve_branch');
    let report = reporter.latest('proj1');
    expect(report).toBeDefined();
    expect(report!.projectId).toBe('proj1');
    expect(report!.kind).toBe('baseline');
    expect(report!.startedAt).toBe(1_000_000);
    expect(report!.finishedAt).toBeNull();
    expect(report!.ok).toBeNull();
    expect(report!.stages.length).toBe(1);
    expect(report!.stages[0]).toEqual({
      stage: 'resolve_branch',
      status: 'running',
      at: 1_000_100,
      error: undefined,
      outputTail: undefined,
    });

    // Stage 2: worktree
    now = 1_000_200;
    handle.stage('worktree');
    report = reporter.latest('proj1');
    expect(report!.stages.length).toBe(2);
    expect(report!.stages[0]).toEqual({
      stage: 'resolve_branch',
      status: 'pass',
      at: 1_000_100,
      error: undefined,
      outputTail: undefined,
    });
    expect(report!.stages[1]).toEqual({
      stage: 'worktree',
      status: 'running',
      at: 1_000_200,
      error: undefined,
      outputTail: undefined,
    });

    // Stage 3: env_copy
    now = 1_000_300;
    handle.stage('env_copy');
    report = reporter.latest('proj1');
    expect(report!.stages.length).toBe(3);
    expect(report!.stages[1].status).toBe('pass');
    expect(report!.stages[2]).toEqual({
      stage: 'env_copy',
      status: 'running',
      at: 1_000_300,
      error: undefined,
      outputTail: undefined,
    });

    // Finish with succeed() - current stage passes, report finishes with ok:true
    now = 1_000_400;
    handle.succeed();
    report = reporter.latest('proj1');
    expect(report!.ok).toBe(true);
    expect(report!.finishedAt).toBe(1_000_400);
    expect(report!.stages[2].status).toBe('pass');
  });

  it('failure path: fail() with error and outputTail, ok:false', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj2', 'pr');
    expect(handle).toBeDefined();

    // Start a stage
    now = 1_000_100;
    handle.stage('resolve_branch');
    let report = reporter.latest('proj2');
    expect(report!.stages.length).toBe(1);

    // Fail with error and tail
    now = 1_000_200;
    handle.fail('Something went wrong', 'Last 100 chars of output');
    report = reporter.latest('proj2');
    expect(report!.ok).toBe(false);
    expect(report!.finishedAt).toBe(1_000_200);
    expect(report!.stages.length).toBe(1);
    expect(report!.stages[0]).toEqual({
      stage: 'resolve_branch',
      status: 'fail',
      at: 1_000_100,
      error: 'Something went wrong',
      outputTail: 'Last 100 chars of output',
    });
  });

  it('fail() without outputTail defaults to null', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj3', 'baseline');
    handle.stage('setup');
    handle.fail('Error occurred');

    const report = reporter.latest('proj3');
    expect(report!.ok).toBe(false);
    expect(report!.stages[0]).toEqual({
      stage: 'setup',
      status: 'fail',
      at: 1_000_000,
      error: 'Error occurred',
      outputTail: null,
    });
  });

  it('skip() records a skipped stage without changing running state', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj4', 'baseline');

    now = 1_000_100;
    handle.stage('resolve_branch');

    now = 1_000_200;
    handle.skip('worktree');

    const report = reporter.latest('proj4');
    expect(report!.stages.length).toBe(2);
    expect(report!.stages[0]).toEqual({
      stage: 'resolve_branch',
      status: 'running',
      at: 1_000_100,
      error: undefined,
      outputTail: undefined,
    });
    expect(report!.stages[1]).toEqual({
      stage: 'worktree',
      status: 'skipped',
      at: 1_000_200,
      error: undefined,
      outputTail: undefined,
    });

    // The running stage is still resolve_branch
    now = 1_000_300;
    handle.succeed();
    const finalReport = reporter.latest('proj4');
    expect(finalReport!.ok).toBe(true);
    expect(finalReport!.stages[0].status).toBe('pass');
  });

  it('latest() returns the most recent report (by startedAt)', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle1 = reporter.begin('proj5', 'baseline');
    handle1.stage('resolve_branch');
    const report1 = reporter.latest('proj5');

    now = 2_000_000;
    const handle2 = reporter.begin('proj5', 'pr');
    handle2.stage('worktree');
    const report2 = reporter.latest('proj5');

    // latest should return the second report (newer startedAt)
    expect(report2!.kind).toBe('pr');
    expect(report2!.startedAt).toBe(2_000_000);
    expect(report1!.startedAt).toBe(1_000_000);
  });

  it('latest() returns null for unknown project', () => {
    const reporter = new PreviewBootReporter();
    const report = reporter.latest('unknown-project');
    expect(report).toBeNull();
  });

  it('finished-ok report replaces stored failure', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    // First report fails
    const handle1 = reporter.begin('proj6', 'baseline');
    handle1.stage('resolve_branch');
    now = 1_000_100;
    handle1.fail('Initial failure');
    const failReport = reporter.latest('proj6');
    expect(failReport!.ok).toBe(false);

    // Second report succeeds
    now = 2_000_000;
    const handle2 = reporter.begin('proj6', 'baseline');
    handle2.stage('resolve_branch');
    now = 2_000_100;
    handle2.succeed();
    const successReport = reporter.latest('proj6');

    // Should return the success report
    expect(successReport!.ok).toBe(true);
    expect(successReport!.startedAt).toBe(2_000_000);
  });

  it('uses Date.now() by default when now is not provided', () => {
    const reporter = new PreviewBootReporter();
    const now = Date.now();
    const handle = reporter.begin('proj7', 'baseline');
    handle.stage('resolve_branch');

    const report = reporter.latest('proj7');
    expect(report!.startedAt).toBeGreaterThanOrEqual(now);
  });

  it('multiple projects have separate reports', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle1 = reporter.begin('projA', 'baseline');
    handle1.stage('resolve_branch');

    now = 2_000_000;
    const handle2 = reporter.begin('projB', 'pr');
    handle2.stage('worktree');

    const reportA = reporter.latest('projA');
    const reportB = reporter.latest('projB');

    expect(reportA!.projectId).toBe('projA');
    expect(reportB!.projectId).toBe('projB');
    expect(reportA!.startedAt).toBe(1_000_000);
    expect(reportB!.startedAt).toBe(2_000_000);
  });

  it('only the latest report per project is kept', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    // Create multiple reports for the same project
    const handle1 = reporter.begin('proj8', 'baseline');
    handle1.stage('resolve_branch');

    now = 2_000_000;
    const handle2 = reporter.begin('proj8', 'baseline');
    handle2.stage('worktree');

    now = 3_000_000;
    const handle3 = reporter.begin('proj8', 'baseline');
    handle3.stage('env_copy');

    // Only the latest should be retrievable
    const report = reporter.latest('proj8');
    expect(report!.startedAt).toBe(3_000_000);
    expect(report!.stages[0].stage).toBe('env_copy');
  });

  // ===== CRITICAL FIX: Handle binding & generational isolation =====

  it('superseded handle becomes a no-op — fail() after begin() replacement leaves new report untouched', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    // Begin first report
    const handle1 = reporter.begin('proj9', 'baseline');
    now = 1_000_100;
    handle1.stage('resolve_branch');

    // Begin second report (supersedes first)
    now = 2_000_000;
    const handle2 = reporter.begin('proj9', 'baseline');
    now = 2_000_100;
    handle2.stage('worktree');

    // Attempt to fail on the old handle — should be a no-op
    now = 2_000_200;
    handle1.fail('stale timeout', 'old tail');

    // Verify handle2's report is untouched (still in-flight, no error)
    const report = reporter.latest('proj9');
    expect(report!.finishedAt).toBeNull();
    expect(report!.ok).toBeNull();
    expect(report!.stages.length).toBe(1);
    expect(report!.stages[0]).toEqual({
      stage: 'worktree',
      status: 'running',
      at: 2_000_100,
      error: undefined,
      outputTail: undefined,
    });

    // Verify handle2's succeed() still works normally
    now = 2_000_300;
    handle2.succeed();
    const finalReport = reporter.latest('proj9');
    expect(finalReport!.ok).toBe(true);
    expect(finalReport!.finishedAt).toBe(2_000_300);
  });

  it('superseded handle stage/skip/succeed are all no-ops', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle1 = reporter.begin('proj10', 'baseline');
    handle1.stage('resolve_branch');

    now = 2_000_000;
    const handle2 = reporter.begin('proj10', 'baseline');
    const stagesAtStart = reporter.latest('proj10')!.stages.length;

    // Attempt operations on the superseded handle1
    handle1.stage('worktree'); // should be no-op
    handle1.skip('env_copy'); // should be no-op
    handle1.succeed(); // should be no-op

    // Verify handle2's report is untouched
    const report = reporter.latest('proj10')!;
    expect(report.stages.length).toBe(stagesAtStart);
    expect(report.finishedAt).toBeNull();
    expect(report.ok).toBeNull();
  });

  it('fail() with no running stage finishes report ok:false but leaves stages untouched', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj11', 'baseline');
    // Intentionally skip stage() to have no running stage

    now = 1_000_100;
    handle.fail('immediate failure');

    const report = reporter.latest('proj11');
    expect(report!.finishedAt).toBe(1_000_100);
    expect(report!.ok).toBe(false);
    expect(report!.stages.length).toBe(0); // no stages were recorded
  });

  it('succeed() with no running stage finishes report ok:true but leaves stages untouched', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj12', 'baseline');
    // Intentionally skip stage() to have no running stage

    now = 1_000_100;
    handle.succeed();

    const report = reporter.latest('proj12');
    expect(report!.finishedAt).toBe(1_000_100);
    expect(report!.ok).toBe(true);
    expect(report!.stages.length).toBe(0); // no stages were recorded
  });

  it('calls on an already-finished report are no-ops', () => {
    let now = 1_000_000;
    const reporter = new PreviewBootReporter(() => now);

    const handle = reporter.begin('proj13', 'baseline');
    handle.stage('resolve_branch');

    now = 1_000_100;
    handle.succeed(); // finish the report

    // Attempt further operations — all should be no-ops
    now = 1_000_200;
    handle.stage('worktree'); // no-op
    handle.skip('env_copy'); // no-op
    handle.fail('late error'); // no-op

    const report = reporter.latest('proj13');
    expect(report!.finishedAt).toBe(1_000_100);
    expect(report!.ok).toBe(true);
    expect(report!.stages.length).toBe(1);
    expect(report!.stages[0].stage).toBe('resolve_branch');
  });
});
