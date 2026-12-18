import { describe, expect, it } from 'vitest';
import {
  autoFixableFailure,
  autoFixTestsReadiness,
  buildAutoFixTestsDescription,
  decideAutoFixTests,
  DEPLOY_RUN_AGAIN_EXIT_CODE,
  deployAskedToRunAgain,
  readAutoFixTestsConfig,
  readAutoFixTestsState,
  testFixEnvironmentOf,
  type AutoFixTestsConfig,
  type AutoFixTestsState,
} from './autoFixTests.js';
import type { DeployEnvironment, DeployRecord } from './index.js';

const PROD: DeployEnvironment = { id: 'env-prod', name: 'production', branch: 'master', command: 'pnpm deploy', testCommand: 'pnpm test', onDeploySuccess: 'none' };
const STAGING: DeployEnvironment = { id: 'env-stg', name: 'staging', branch: 'staging', command: 'pnpm deploy:stg', onDeploySuccess: 'none' };
const DANA = { userId: 'u-dana', userName: 'Dana' };

function project(cfg: Partial<AutoFixTestsConfig> = {}, over: Record<string, unknown> = {}) {
  return {
    autoFixTests: { enabled: true, environmentId: PROD.id, maxAttempts: 3, armedBy: DANA, ...cfg },
    deployConfig: { environments: [PROD, STAGING] },
    github: { repoOwner: 'o' },
    ...over,
  };
}

function failed(over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id: 'run-1', projectId: 'p1', environmentId: PROD.id, environmentName: 'production', branch: 'master', command: 'pnpm deploy',
    startedAt: 1, finishedAt: 2, outcome: 'failure', testOutcome: 'failed', testReportPending: false, commitSha: 'sha-a',
    testLogTail: 'FAIL auth.test.ts', testReport: { summary: '1 of 10 failed', failingTests: [{ name: 'logs in', file: 'auth.test.ts', error: 'expected 200' }], parseConfidence: 'high' },
    ...over,
  };
}

function state(over: Partial<AutoFixTestsState> = {}): AutoFixTestsState {
  return { environmentId: PROD.id, attempts: 1, lastRecordId: 'run-0', lastCommitSha: 'sha-0', lastTodoId: 't0', lastJobId: 'j0', lastStartedAt: 1, ...over };
}

const alive = () => true;
const gone = () => false;

describe('readAutoFixTestsConfig', () => {
  it('reads anything malformed as off, with the default tries', () => {
    expect(readAutoFixTestsConfig(null)).toEqual({ enabled: false, environmentId: null, maxAttempts: 3, armedBy: null });
    expect(readAutoFixTestsConfig({ enabled: 'yes', maxAttempts: 99, armedBy: { userName: 'x' } }))
      .toEqual({ enabled: false, environmentId: null, maxAttempts: 3, armedBy: null });
  });

  it('round-trips a stored config', () => {
    const cfg = { enabled: true, environmentId: 'env-prod', maxAttempts: 5, armedBy: DANA };
    expect(readAutoFixTestsConfig(JSON.parse(JSON.stringify(cfg)))).toEqual(cfg);
  });
});

describe('readAutoFixTestsState', () => {
  it('drops a state with no environment, keeps a stored one', () => {
    expect(readAutoFixTestsState({ attempts: 2 })).toBeNull();
    expect(readAutoFixTestsState(state({ stoppedAt: 9 }))).toEqual(state({ stoppedAt: 9 }));
  });
});

describe('autoFixTestsReadiness', () => {
  it('names what is missing, in order', () => {
    expect(autoFixTestsReadiness(project({ enabled: false })).state).toBe('off');
    expect(autoFixTestsReadiness(project({ environmentId: null })).state).toBe('no_environment');
    expect(autoFixTestsReadiness(project({ environmentId: 'gone' })).state).toBe('environment_missing');
    expect(autoFixTestsReadiness(project({}, { deployConfig: { environments: [{ ...PROD, command: ' ' }] } })).state).toBe('no_command');
    // No test command is fine: its deploy command can still fail.
    expect(autoFixTestsReadiness(project({ environmentId: STAGING.id })).state).toBe('ready');
    expect(autoFixTestsReadiness(project({}, { github: null })).state).toBe('not_linked');
    expect(autoFixTestsReadiness(project({ armedBy: null })).state).toBe('no_actor');
    expect(autoFixTestsReadiness(project())).toEqual({ state: 'ready', environment: PROD, actor: DANA });
  });
});

describe('decideAutoFixTests', () => {
  it('starts the first fix when the chosen environment\'s tests fail', () => {
    expect(decideAutoFixTests(project(), null, failed(), alive)).toMatchObject({ action: 'start', attempt: 1, failure: { kind: 'fix' } });
  });

  // Regression: tests skipped, the deploy command failed (exit 1) — and Fix failed tests started nothing.
  it('starts a fix when the deploy command fails, with tests skipped or passed', () => {
    const deployFailed = (over: Partial<DeployRecord> = {}) => failed({
      phase: 'deploying', testOutcome: 'skipped', testReport: undefined, testLogTail: null, exitCode: 1, logTail: 'ERROR: failed to solve', ...over,
    });
    for (const rec of [deployFailed(), deployFailed({ testOutcome: 'passed' }), deployFailed({ testOutcome: undefined, testCommand: null })]) {
      const decision = decideAutoFixTests(project(), null, rec, alive);
      expect(decision).toMatchObject({ action: 'start', attempt: 1, failure: { kind: 'deploy', title: 'Fix failed deploy to production' } });
    }
    // A fix someone already started from the run's "Start job to fix deploy".
    expect(decideAutoFixTests(project(), null, deployFailed({ filedTickets: { deploy: 't9' } }), alive))
      .toEqual({ action: 'skip', reason: 'already_filed' });
    // A deploy command that asked to be run again (exit 75: the base moved after the test gate) found nothing to fix.
    expect(decideAutoFixTests(project(), null, deployFailed({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE }), alive))
      .toEqual({ action: 'skip', reason: 'run_again' });
    expect(deployAskedToRunAgain(deployFailed({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE }))).toBe(true);
    for (const rec of [
      deployFailed(),
      failed({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE }), // the test phase's exit, not the deploy command's
      deployFailed({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, interrupted: true }),
      deployFailed({ exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, outcome: 'cancelled' }),
    ]) expect(deployAskedToRunAgain(rec)).toBe(false);
    // Its test-fix slot says nothing about it.
    expect(decideAutoFixTests(project(), null, deployFailed({ filedTickets: { fix: 't9' } }), alive).action).toBe('start');
  });

  it('waits for the failure analysis, so the job is handed the failing tests by name', () => {
    expect(decideAutoFixTests(project(), null, failed({ testReportPending: true }), alive))
      .toEqual({ action: 'skip', reason: 'analysis_pending' });
  });

  it('ignores runs that are not a failure it fixes', () => {
    for (const rec of [
      failed({ outcome: 'running', testOutcome: undefined }),
      failed({ testOutcome: undefined, phase: 'testing', outcome: 'cancelled' }), // stopped by a person
      failed({ testOutcome: 'passed', phase: 'deploying', outcome: 'cancelled' }),
      failed({ interrupted: true }),
      failed({ testOutcome: 'passed', phase: 'deploying', interrupted: true }), // cut off by a restart
      failed({ testOutcome: 'passed', phase: 'auditing' }), // an audit blocked it: Fix what it blocks
    ]) {
      expect(decideAutoFixTests(project(), null, rec, alive).action).toBe('skip');
    }
  });

  it('ignores other environments, and does nothing when not ready', () => {
    expect(decideAutoFixTests(project(), null, failed({ environmentId: STAGING.id }), alive))
      .toEqual({ action: 'skip', reason: 'other_environment' });
    expect(decideAutoFixTests(project({ enabled: false }), null, failed(), alive))
      .toEqual({ action: 'skip', reason: 'not_ready' });
  });

  it('starts one job per run: a run already handled, or with a fix filed by hand, starts nothing', () => {
    expect(decideAutoFixTests(project(), state({ lastRecordId: 'run-1' }), failed(), alive))
      .toEqual({ action: 'skip', reason: 'already_handled' });
    expect(decideAutoFixTests(project(), null, failed({ filedTickets: { fix: 't9' } }), alive))
      .toEqual({ action: 'skip', reason: 'already_filed' });
  });

  it('the same commit failing while its fix job still works is the same failure', () => {
    const s = state({ lastCommitSha: 'sha-a' });
    expect(decideAutoFixTests(project(), s, failed(), alive)).toEqual({ action: 'skip', reason: 'fix_in_progress' });
    // The fix job ended without landing anything: try again.
    expect(decideAutoFixTests(project(), s, failed(), gone)).toMatchObject({ action: 'start', attempt: 2 });
  });

  it('a run carrying the landed fix still failing is the next attempt; past the cap it stops', () => {
    const landed = { lastFixLandedAt: 1 };
    expect(decideAutoFixTests(project(), state({ attempts: 2, ...landed }), failed(), alive)).toMatchObject({ action: 'start', attempt: 3 });
    expect(decideAutoFixTests(project(), state({ attempts: 3, ...landed }), failed(), alive)).toEqual({ action: 'stop', attempts: 3 });
    expect(decideAutoFixTests(project(), state({ attempts: 3, stoppedAt: 5 }), failed(), alive))
      .toEqual({ action: 'skip', reason: 'stopped' });
  });

  // Regression: fix 3's PR was still waiting to merge when a deploy of other
  // merges failed; that failure was counted against it and the
  // loop gave up with the fix never deployed.
  it('a failing run that does not carry the fix yet spends no attempt', () => {
    // Not landed at all, its job still at work.
    expect(decideAutoFixTests(project(), state({ attempts: 3 }), failed({ commitSha: 'other' }), alive))
      .toEqual({ action: 'skip', reason: 'fix_not_landed' });
    // Landed after this run started.
    expect(decideAutoFixTests(project(), state({ attempts: 3, lastFixLandedAt: 50 }), failed({ startedAt: 40, commitSha: 'other' }), alive))
      .toEqual({ action: 'skip', reason: 'fix_not_landed' });
    // The redeploy the landing started, stamped the same instant: it names the fix's branch.
    expect(decideAutoFixTests(project(), state({ attempts: 1, lastFixLandedAt: 50, lastFixBranch: 'ticket-fix' }), failed({ startedAt: 49, automatic: { landings: 1, branches: ['ticket-fix'], firstLandedAt: 49, testFix: true } }), alive))
      .toMatchObject({ action: 'start', attempt: 2 });
    // A fix job that ended without landing frees the loop to try again.
    expect(decideAutoFixTests(project(), state({ attempts: 1 }), failed({ commitSha: 'other' }), gone))
      .toMatchObject({ action: 'start', attempt: 2 });
  });

  it('round-trips the landing and branch of the fix', () => {
    expect(readAutoFixTestsState(state({ lastFixLandedAt: 7, lastFixBranch: 'ticket-fix' }))).toMatchObject({ lastFixLandedAt: 7, lastFixBranch: 'ticket-fix' });
  });

  it('a successful deploy resets the count; passing tests alone do not', () => {
    expect(decideAutoFixTests(project(), state({ attempts: 3, stoppedAt: 5 }), failed({ outcome: 'success', testOutcome: 'passed' }), alive))
      .toEqual({ action: 'reset' });
    expect(decideAutoFixTests(project(), null, failed({ outcome: 'success', testOutcome: 'passed' }), alive).action).toBe('skip');
    expect(decideAutoFixTests(project(), state({ attempts: 2, lastFixLandedAt: 1 }), failed({ phase: 'deploying', testOutcome: 'passed' }), alive))
      .toMatchObject({ action: 'start', attempt: 3, failure: { kind: 'deploy' } });
  });

  it('a count kept for another environment does not carry over', () => {
    expect(decideAutoFixTests(project(), state({ environmentId: STAGING.id, attempts: 3 }), failed(), alive))
      .toMatchObject({ action: 'start', attempt: 1 });
  });
});

describe('buildAutoFixTestsDescription', () => {
  it('says where the job sits in the loop, then hands over the failures', () => {
    const rec = failed();
    const text = buildAutoFixTestsDescription(rec, autoFixableFailure(rec)!, 2, 3);
    expect(text).toContain('Fix failed deploys, attempt 2 of 3');
    expect(text).toContain('the tests failed on a deploy to production');
    expect(text).toContain('1 earlier fix job did not make the deploy work');
    expect(text).toContain('Do not skip, delete or weaken tests');
    expect(text).toContain('- logs in (auth.test.ts): expected 200');
    expect(text).toContain('FAIL auth.test.ts');
  });

  it('hands a failed deploy command its log and the deploy finish line', () => {
    const rec = failed({ phase: 'deploying', testOutcome: 'skipped', exitCode: 1, logTail: 'ERROR: failed to solve' });
    const text = buildAutoFixTestsDescription(rec, autoFixableFailure(rec)!, 1, 3);
    expect(text).toContain('the deploy command failed on a deploy to production at sha-a');
    expect(text).toContain('The deploy command failed while deploying `master` to production (exit 1).');
    expect(text).toContain('ERROR: failed to solve');
  });
});

describe('testFixEnvironmentOf — which merges redeploy at once', () => {
  const state: AutoFixTestsState = { environmentId: 'env-stg', attempts: 1, lastRecordId: 'r1', lastCommitSha: 'c', lastTodoId: 't-fix', lastJobId: 'j-fix', lastStartedAt: 1 };
  const on: AutoFixTestsConfig = { enabled: true, environmentId: 'env-stg', maxAttempts: 3, armedBy: { userId: 'u', userName: 'U' } };

  it('the latest fix’s branch redeploys the environment whose tests failed', () => {
    expect(testFixEnvironmentOf({ autoFixTests: on, autoFixTestsState: state }, 't-fix')).toBe('env-stg');
  });

  it('any other branch, no loop state, or the feature off: none', () => {
    expect(testFixEnvironmentOf({ autoFixTests: on, autoFixTestsState: state }, 't-other')).toBeNull();
    expect(testFixEnvironmentOf({ autoFixTests: on, autoFixTestsState: null }, 't-fix')).toBeNull();
    expect(testFixEnvironmentOf({ autoFixTests: { ...on, enabled: false }, autoFixTestsState: state }, 't-fix')).toBeNull();
    expect(testFixEnvironmentOf({ autoFixTests: on, autoFixTestsState: state }, null)).toBeNull();
  });
});
