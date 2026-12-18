import { describe, expect, it } from 'vitest';
import {
  activeDeployFixLoopOfEnvironment,
  activeDeployFixLoopOfTask,
  buildDeployFixLoopFollowup,
  decideDeployFixLoop,
  DEPLOY_FIX_LOOP_MAX_FAILURES,
  deployFixLoopOfTask,
  deployFixLoopStatus,
  DEPLOY_FIX_LOOP_MAX_RUN_AGAIN,
  deployFixLoopReadiness,
  deployRunFailureBrief,
  readDeployFixLoops,
  type DeployFixLoop,
} from './deployFixLoop.js';
import { buildDeployFailureDescription } from './deployFixBrief.js';
import { buildFixFailureDescription, DEPLOY_RUN_AGAIN_EXIT_CODE } from './autoFixTests.js';
import type { DeployEnvironment, DeployRecord } from './index.js';

const ENV = { id: 'env', name: 'prod', branch: 'master', command: 'deploy.sh' } as DeployEnvironment;

function loop(over: Partial<DeployFixLoop> = {}): DeployFixLoop {
  return {
    environmentId: 'env', todoId: 't', armedBy: { userId: 'u', userName: 'U' }, startedAt: 100, failures: 0,
    lastRecordId: null, lastFailureAt: null, landedAt: 200, branch: 'ticket-t', ...over,
  };
}

function run(over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id: 'r', projectId: 'p', environmentId: 'env', environmentName: 'prod', branch: 'master', command: 'deploy.sh',
    startedAt: 300, finishedAt: 400, outcome: 'failure', exitCode: 1, commitSha: 'abcdef1234567', phase: 'deploying', logTail: 'boom',
    ...over,
  } as DeployRecord;
}

describe('decideDeployFixLoop', () => {
  it('a deploy carrying the fix that works ends it', () => {
    expect(decideDeployFixLoop(loop(), run({ outcome: 'success' }))).toEqual({ action: 'succeeded' });
  });

  it('a deploy carrying the fix that fails goes back to the job', () => {
    expect(decideDeployFixLoop(loop({ failures: 1 }), run())).toEqual({ action: 'send_back', failures: 2 });
  });

  it('gives up on the last failure', () => {
    expect(decideDeployFixLoop(loop({ failures: DEPLOY_FIX_LOOP_MAX_FAILURES - 1 }), run()))
      .toEqual({ action: 'give_up', failures: DEPLOY_FIX_LOOP_MAX_FAILURES });
  });

  it("counts the redeploy that stamped its start before the landing, by its branch", () => {
    const rec = run({ startedAt: 199, automatic: { landings: 1, branches: ['ticket-t'], firstLandedAt: 199, testFix: true } });
    expect(decideDeployFixLoop(loop(), rec)).toEqual({ action: 'send_back', failures: 1 });
  });

  it("ignores another merge's automatic deploy before the fix landed", () => {
    const rec = run({ automatic: { landings: 1, branches: ['other'], firstLandedAt: 250 } });
    expect(decideDeployFixLoop(loop({ landedAt: null }), rec)).toEqual({ action: 'ignore' });
  });

  it('judges a deploy a person pressed before anything landed: they may have fixed it by hand', () => {
    expect(decideDeployFixLoop(loop({ landedAt: null }), run({ outcome: 'success' }))).toEqual({ action: 'succeeded' });
    expect(decideDeployFixLoop(loop({ landedAt: null }), run())).toEqual({ action: 'send_back', failures: 1 });
  });

  it('ignores runs that started before it, or before the failure it last handled', () => {
    expect(decideDeployFixLoop(loop(), run({ startedAt: 50 }))).toEqual({ action: 'ignore' });
    expect(decideDeployFixLoop(loop({ lastFailureAt: 350, landedAt: null }), run({ startedAt: 340 }))).toEqual({ action: 'ignore' });
  });

  it('acts on a run once, and only once its analysis finished', () => {
    expect(decideDeployFixLoop(loop({ lastRecordId: 'r' }), run())).toEqual({ action: 'ignore' });
    expect(decideDeployFixLoop(loop(), run({ testReportPending: true }))).toEqual({ action: 'ignore' });
  });

  it('a person stopping the deploy carrying the fix stops it', () => {
    expect(decideDeployFixLoop(loop(), run({ outcome: 'cancelled' }))).toEqual({ action: 'stopped' });
    expect(decideDeployFixLoop(loop({ landedAt: null }), run({ outcome: 'cancelled' }))).toEqual({ action: 'ignore' });
  });

  it('runs a deploy a restart cut off again', () => {
    expect(decideDeployFixLoop(loop(), run({ interrupted: true }))).toEqual({ action: 'redeploy', failures: 1 });
  });

  it('runs a deploy again when its command asked to (exit 75), without spending a failure or waking the job', () => {
    const asked = run({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, logTail: 'ERROR: origin/master moved after the test preflight.' });
    expect(decideDeployFixLoop(loop({ failures: 2 }), asked)).toEqual({ action: 'run_again', runAgain: 1 });
    expect(decideDeployFixLoop(loop({ failures: 2, runAgain: 2 }), asked)).toEqual({ action: 'run_again', runAgain: 3 });
    // Only the deploy command can ask: a test phase or a cut-off run exiting 75 is not a request.
    expect(decideDeployFixLoop(loop(), run({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, phase: 'testing', testOutcome: 'failed' }))).toEqual({ action: 'send_back', failures: 1 });
    expect(decideDeployFixLoop(loop(), run({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, interrupted: true }))).toEqual({ action: 'redeploy', failures: 1 });
    // It still has to be a deploy that carries the fix.
    expect(decideDeployFixLoop(loop({ landedAt: null }), { ...asked, automatic: { branches: [] } } as DeployRecord)).toEqual({ action: 'ignore' });
  });

  it('hands a deploy that keeps asking to be run again to the job as a failure', () => {
    const asked = run({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE });
    expect(decideDeployFixLoop(loop({ failures: 1, runAgain: DEPLOY_FIX_LOOP_MAX_RUN_AGAIN }), asked)).toEqual({ action: 'send_back', failures: 2 });
    expect(decideDeployFixLoop(loop({ failures: DEPLOY_FIX_LOOP_MAX_FAILURES - 1, runAgain: DEPLOY_FIX_LOOP_MAX_RUN_AGAIN }), asked))
      .toEqual({ action: 'give_up', failures: DEPLOY_FIX_LOOP_MAX_FAILURES });
  });

  it('ignores other environments, running runs and a stopped loop', () => {
    expect(decideDeployFixLoop(loop(), run({ environmentId: 'other' }))).toEqual({ action: 'ignore' });
    expect(decideDeployFixLoop(loop(), run({ outcome: 'running' }))).toEqual({ action: 'ignore' });
    expect(decideDeployFixLoop(loop({ stoppedAt: 1 }), run())).toEqual({ action: 'ignore' });
  });

  it('judges nothing while paused, a pressed deploy included', () => {
    expect(decideDeployFixLoop(loop({ pausedAt: 250 }), run())).toEqual({ action: 'ignore' });
    expect(decideDeployFixLoop(loop({ pausedAt: 250, landedAt: null }), run())).toEqual({ action: 'ignore' });
  });
});

describe('deployRunFailureBrief', () => {
  it('picks the brief for where the run stopped', () => {
    const tests = run({ testOutcome: 'failed', phase: 'testing', testLogTail: 'FAIL a' });
    expect(deployRunFailureBrief(tests)).toEqual({ kind: 'fix', description: buildFixFailureDescription(tests) });
    expect(deployRunFailureBrief(run())).toEqual({ kind: 'deploy', description: buildDeployFailureDescription(run()) });
    const audit = run({
      phase: 'auditing',
      audits: [{ auditId: 'sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'blocked' }],
    });
    const brief = deployRunFailureBrief(audit);
    expect(brief.kind).toBe('audit:sec');
    expect(brief.description).toContain('Security audit');
  });
});

describe('the briefs', () => {
  it('asks a deploy fix for the real log, a reproduction, the rest of the deploy and evidence', () => {
    const text = buildDeployFailureDescription(run());
    expect(text).toContain('get the full log');
    expect(text).toContain('Reproduce it');
    expect(text).toContain('has not run on this commit');
    expect(text).toContain('Do not call anything fixed or working unless you ran it');
    expect(text).toContain('even where project notes say not to run builds or tests');
    expect(text).toContain('boom');
  });

  it('asks a test fix for the whole test command and the deploy after it', () => {
    const text = buildFixFailureDescription(run({ testOutcome: 'failed', phase: 'testing', testCommand: 'pnpm test' }));
    expect(text).toContain('Run the full test command (`pnpm test`)');
    expect(text).toContain('The deploy command (`deploy.sh`) has not run on this commit');
  });

  it('tells the job its earlier work merged, and hands over the new output', () => {
    const text = buildDeployFixLoopFollowup(run(), 2);
    expect(text).toContain(`failed deploy 2 of ${DEPLOY_FIX_LOOP_MAX_FAILURES}`);
    expect(text).toContain('fetch it and merge it into your branch');
    expect(text).toContain('boom');
  });
});

describe('finding a loop', () => {
  const project = { deployFixLoops: [loop(), loop({ environmentId: 'done', todoId: 'old', stoppedAt: 5 })] };

  it('finds running loops only', () => {
    expect(activeDeployFixLoopOfTask(project, 't')?.environmentId).toBe('env');
    expect(activeDeployFixLoopOfTask(project, 'old')).toBeNull();
    expect(activeDeployFixLoopOfTask(project, null)).toBeNull();
    expect(activeDeployFixLoopOfEnvironment(project, 'env')?.todoId).toBe('t');
    expect(activeDeployFixLoopOfEnvironment(project, 'done')).toBeNull();
  });

  it('a paused loop no longer merges its task, but still holds its environment and shows on its job', () => {
    const paused = { deployFixLoops: [loop({ pausedAt: 5, pausedBy: 'Ana' })] };
    expect(activeDeployFixLoopOfTask(paused, 't')).toBeNull();
    expect(activeDeployFixLoopOfEnvironment(paused, 'env')?.todoId).toBe('t');
    expect(deployFixLoopOfTask(paused, 't')?.pausedBy).toBe('Ana');
    expect(deployFixLoopOfTask(project, 'old')?.stoppedAt).toBe(5);
  });
});

describe('deployFixLoopStatus', () => {
  it('says running, paused (by whom) or stopped, with the failures spent', () => {
    expect(deployFixLoopStatus(loop(), 'patch')).toBe('Deploying patch until it works');
    expect(deployFixLoopStatus(loop({ failures: 2, pausedAt: 5, pausedBy: 'Ana' }), 'patch'))
      .toBe(`Deploy until it works paused for patch by Ana · 2 of ${DEPLOY_FIX_LOOP_MAX_FAILURES} deploys failed`);
    expect(deployFixLoopStatus(loop({ stoppedAt: 5, stopReason: 'gone' }), 'patch')).toBe('Deploy until it works stopped for patch: gone');
  });
});

describe('deployFixLoopReadiness', () => {
  const ready = { deployConfig: { environments: [ENV] }, github: {}, baseBranch: 'master' };

  it('needs a repository, the environment, a command and the base branch', () => {
    expect(deployFixLoopReadiness(ready, 'env').state).toBe('ready');
    expect(deployFixLoopReadiness({ ...ready, github: null }, 'env').state).toBe('not_linked');
    expect(deployFixLoopReadiness({ ...ready, baseBranch: null }, 'env').state).toBe('no_base_branch');
    expect(deployFixLoopReadiness(ready, 'gone').state).toBe('environment_missing');
    expect(deployFixLoopReadiness({ ...ready, deployConfig: { environments: [{ ...ENV, command: ' ' }] } }, 'env').state).toBe('no_command');
    expect(deployFixLoopReadiness({ ...ready, baseBranch: 'main' }, 'env').state).toBe('branch_mismatch');
  });
});

describe('readDeployFixLoops', () => {
  it('drops what is malformed and keeps what is whole', () => {
    expect(readDeployFixLoops(null)).toEqual([]);
    expect(readDeployFixLoops([{ environmentId: 'env' }, 7])).toEqual([]);
    const [read] = readDeployFixLoops([JSON.parse(JSON.stringify(loop()))]);
    expect(read).toMatchObject({ environmentId: 'env', todoId: 't', landedAt: 200, branch: 'ticket-t', failures: 0, pausedAt: null });
    const [paused] = readDeployFixLoops([loop({ pausedAt: 9, pausedBy: 'Ana' })]);
    expect(paused).toMatchObject({ pausedAt: 9, pausedBy: 'Ana' });
  });
});
