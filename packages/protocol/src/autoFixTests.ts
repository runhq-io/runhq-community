/**
 * Fix failed deploys — a project's automatic answer to a deploy that failed.
 * (Stored as `autoFixTests`: it began as "Fix failed tests", and a failed
 * deploy command is now a failure it fixes too.)
 *
 * When a deploy of the chosen environment fails — its tests failed, or its
 * deploy command did — the project files a task with the failure (the same
 * brief the Deploy tab's "Start job to fix failures" / "Start job to fix
 * deploy" button writes) and starts a job on it. With the rest of Automation
 * on, the loop closes by itself: the job finishes → its pull request is audited
 * and merged ("Merge when ready") → the merge lands → that environment deploys
 * again. A deploy that succeeds ends the loop; one that fails starts the next
 * fix. A deploy an audit blocked is the audit's own "Fix what it blocks".
 *
 * A loop that never converges must not run forever, so the project counts the
 * fix jobs it has started since the environment last deployed and stops at
 * {@link AutoFixTestsConfig.maxAttempts}. A successful deploy — a person's or
 * the loop's own — resets the count.
 *
 * The rules live here, in the protocol, because the workspace that starts the
 * jobs and the settings page that explains them read the same ones.
 */
import { buildDeployFailureDescription, testFixStandard } from './deployFixBrief.js';
import type { DeployEnvironment, DeployRecord, DeployTicketKind } from './index.js';

/** The member an automation acts as — who switched it on (or last changed it). */
export interface AutomationActor {
  userId: string;
  userName: string;
}

export interface AutoFixTestsConfig {
  enabled: boolean;
  /** The environment whose failed deploys start a fix — a {@link DeployEnvironment.id}. Null = not chosen yet. */
  environmentId: string | null;
  /** How many fix jobs in a row, without a successful deploy in between, before it stops. */
  maxAttempts: number;
  /**
   * The member the fix tasks are filed by and the jobs started as: whoever
   * switched it on or last changed it. An automation acts as the person who
   * armed it — which is also what lets "Merge when ready" trust the fix: the
   * work is that member's, and merges itself when they are on its list.
   */
  armedBy: AutomationActor | null;
}

export const DEFAULT_AUTO_FIX_TESTS_MAX_ATTEMPTS = 3;
export const MAX_AUTO_FIX_TESTS_ATTEMPTS = 10;

export const DEFAULT_AUTO_FIX_TESTS_CONFIG: AutoFixTestsConfig = {
  enabled: false,
  environmentId: null,
  maxAttempts: DEFAULT_AUTO_FIX_TESTS_MAX_ATTEMPTS,
  armedBy: null,
};

export function isValidAutoFixTestsMaxAttempts(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_AUTO_FIX_TESTS_ATTEMPTS;
}

/** The stored config, read defensively: anything malformed reads as off. */
export function readAutoFixTestsConfig(raw: unknown): AutoFixTestsConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AUTO_FIX_TESTS_CONFIG };
  const r = raw as Partial<Record<keyof AutoFixTestsConfig, unknown>>;
  const actor = r.armedBy as Partial<AutomationActor> | null | undefined;
  return {
    enabled: r.enabled === true,
    environmentId: typeof r.environmentId === 'string' && r.environmentId.length > 0 ? r.environmentId : null,
    maxAttempts: isValidAutoFixTestsMaxAttempts(r.maxAttempts) ? r.maxAttempts : DEFAULT_AUTO_FIX_TESTS_MAX_ATTEMPTS,
    armedBy: actor && typeof actor.userId === 'string' && actor.userId
      ? { userId: actor.userId, userName: typeof actor.userName === 'string' ? actor.userName : actor.userId }
      : null,
  };
}

/**
 * Where the loop stands for the environment: the fix jobs started since it
 * last deployed. Null = none (never failed, or deployed since).
 */
export interface AutoFixTestsState {
  environmentId: string;
  /** Fix jobs started since the environment last deployed. */
  attempts: number;
  /** The failed run the latest fix job was started for. */
  lastRecordId: string | null;
  /** The commit that run tested — a later failure of the SAME commit is the same failure. */
  lastCommitSha: string | null;
  lastTodoId: string | null;
  lastJobId: string | null;
  lastStartedAt: number | null;
  /**
   * When the latest fix's branch landed on the base (its merge reached the
   * project's checkout). Null/absent until it has. A deploy started before
   * this does not carry the fix, so its failing tests say nothing about it.
   */
  lastFixLandedAt?: number | null;
  /** The latest fix job's branch — a run deploying it (its `automatic.branches`) carries the fix. */
  lastFixBranch?: string | null;
  /**
   * Set when it gave up: the deploy failed again after {@link attempts} fix
   * jobs. Nothing starts until a deploy succeeds or someone starts it again.
   */
  stoppedAt?: number | null;
  /** Why the latest attempt could not start a job, in words a person can act on. */
  lastError?: string | null;
}

/**
 * The environment a merged branch redeploys as a fix: the one whose failed
 * deploy the loop started that branch's task for (its latest fix). Null when
 * Fix failed deploys is off or the branch's task is not its fix.
 */
export function testFixEnvironmentOf(
  project: { autoFixTests?: AutoFixTestsConfig | null; autoFixTestsState?: AutoFixTestsState | null },
  branchTodoId: string | null | undefined,
): string | null {
  const state = project.autoFixTestsState;
  if (!project.autoFixTests?.enabled || !state || !branchTodoId) return null;
  return state.lastTodoId === branchTodoId ? state.environmentId : null;
}

export function readAutoFixTestsState(raw: unknown): AutoFixTestsState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Record<keyof AutoFixTestsState, unknown>>;
  if (typeof r.environmentId !== 'string' || !r.environmentId) return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    environmentId: r.environmentId,
    attempts: num(r.attempts) ?? 0,
    lastRecordId: str(r.lastRecordId),
    lastCommitSha: str(r.lastCommitSha),
    lastTodoId: str(r.lastTodoId),
    lastJobId: str(r.lastJobId),
    lastStartedAt: num(r.lastStartedAt),
    ...(num(r.lastFixLandedAt) !== null ? { lastFixLandedAt: num(r.lastFixLandedAt) } : {}),
    ...(str(r.lastFixBranch) ? { lastFixBranch: str(r.lastFixBranch) } : {}),
    ...(num(r.stoppedAt) !== null ? { stoppedAt: num(r.stoppedAt) } : {}),
    ...(str(r.lastError) ? { lastError: str(r.lastError) } : {}),
  };
}

/**
 * Whether a failed deploy can start a fix, and if not, why — one answer for
 * the workspace and the settings page.
 */
export type AutoFixTestsReadiness =
  | { state: 'ready'; environment: DeployEnvironment; actor: AutomationActor }
  | { state: 'off' }
  | { state: 'no_environment' }
  | { state: 'environment_missing' }
  /** The environment has no deploy command, so it never deploys. */
  | { state: 'no_command'; environment: DeployEnvironment }
  /** No repository: the fix has no pull request to land through. */
  | { state: 'not_linked' }
  /** Nobody to act as (a config from before it was recorded). */
  | { state: 'no_actor' };

export function autoFixTestsReadiness(project: {
  autoFixTests?: AutoFixTestsConfig | null;
  deployConfig?: { environments: DeployEnvironment[] } | null;
  github?: unknown;
}): AutoFixTestsReadiness {
  const cfg = project.autoFixTests;
  if (!cfg?.enabled) return { state: 'off' };
  if (!cfg.environmentId) return { state: 'no_environment' };
  const environment = project.deployConfig?.environments.find((e) => e.id === cfg.environmentId);
  if (!environment) return { state: 'environment_missing' };
  if (!environment.command.trim()) return { state: 'no_command', environment };
  if (!project.github) return { state: 'not_linked' };
  if (!cfg.armedBy) return { state: 'no_actor' };
  return { state: 'ready', environment, actor: cfg.armedBy };
}

/** A run whose test phase failed and gated the deploy — not one stopped partway or cut off by a restart. */
export function isTestGatedFailure(rec: DeployRecord): boolean {
  return rec.outcome === 'failure' && rec.testOutcome === 'failed' && !rec.interrupted;
}

/**
 * A run whose deploy command failed — after its tests passed, or with none run
 * — not one stopped partway or cut off by a restart. A run from before runs had
 * phases was a deploy command alone.
 */
export function isDeployCommandFailure(rec: DeployRecord): boolean {
  if (rec.outcome !== 'failure' || rec.interrupted) return false;
  return rec.phase === 'deploying' || (rec.phase === undefined && !rec.testOutcome);
}

/**
 * The exit code a deploy command uses to ask to be run again: `EX_TEMPFAIL` of
 * sysexits.h, "temporary failure, try again later". It found nothing wrong with
 * the code — the moment was wrong: the base moved after the tests passed
 * (scripts/deploy-preflight.sh), a provider was busy. No fix job is started for
 * it (decideAutoFixTests) and Deploy until it works deploys again without
 * spending a failure or waking its job (decideDeployFixLoop).
 */
export const DEPLOY_RUN_AGAIN_EXIT_CODE = 75;

/**
 * A run whose deploy command asked to be run again, rather than failed. Only
 * that command's own exit is a request: {@link isDeployCommandFailure} already
 * rules out a test-phase exit, a cancelled run and one a restart cut off
 * (`interrupted`, whose recorded code says nothing).
 */
export function deployAskedToRunAgain(rec: DeployRecord): boolean {
  return isDeployCommandFailure(rec) && rec.exitCode === DEPLOY_RUN_AGAIN_EXIT_CODE;
}

/** The failure a run hands a fix job: the ticket slot it is filed in, its title and its write-up. */
export interface AutoFixableFailure {
  /** The run's ticket slot: `fix` = its tests failed, `deploy` = its deploy command did. */
  kind: Extract<DeployTicketKind, 'fix' | 'deploy'>;
  title: string;
  description: string;
}

/**
 * The failure of a run this automation fixes, or null when it is not one: it
 * worked, is still going, was stopped or cut off, or an audit blocked it (that
 * is the audit's own "Fix what it blocks").
 */
export function autoFixableFailure(rec: DeployRecord): AutoFixableFailure | null {
  if (isTestGatedFailure(rec)) return { kind: 'fix', title: fixFailureTitle(rec), description: buildFixFailureDescription(rec) };
  if (isDeployCommandFailure(rec)) return { kind: 'deploy', title: deployFailureTitle(rec), description: buildDeployFailureDescription(rec) };
  return null;
}

/**
 * What a deploy run means for the loop.
 *
 *  - `start`  — start fix number `attempt` on `failure`.
 *  - `stop`   — the deploy failed again with every attempt spent: give up.
 *  - `reset`  — the environment deployed: the count starts over.
 *  - `skip`   — nothing to do, and why (logged).
 */
export type AutoFixTestsDecision =
  | { action: 'start'; attempt: number; failure: AutoFixableFailure }
  | { action: 'stop'; attempts: number }
  | { action: 'reset' }
  | {
      action: 'skip';
      reason:
        | 'not_ready'
        | 'other_environment'
        | 'not_a_failure'
        | 'analysis_pending'
        | 'already_filed'
        | 'already_handled'
        | 'fix_in_progress'
        | 'fix_not_landed'
        | 'stopped'
        /** The deploy command asked to be run again ({@link DEPLOY_RUN_AGAIN_EXIT_CODE}): nothing to fix. */
        | 'run_again';
    };

/**
 * Decide what a run means. Pure: `jobInProgress` answers whether the latest
 * fix job is still around to finish its work (exists, not ended).
 *
 * A fix is judged only by a deploy that carries it. A failing run that
 * started before the latest fix landed (or while it has not landed at all),
 * with its job still at work, is the same failure again — someone else's
 * merge deployed first, or Deploy was pressed again — so it starts nothing and
 * spends no attempt (`fix_not_landed`). Regression: fix 3's PR was still
 * waiting to merge when a deploy of other work failed, and that failure was
 * counted against it — the loop gave up with the fix never
 * deployed. A fix whose job ended without landing frees the loop to try again.
 */
export function decideAutoFixTests(
  project: Parameters<typeof autoFixTestsReadiness>[0],
  state: AutoFixTestsState | null,
  rec: DeployRecord,
  jobInProgress: (jobId: string) => boolean,
): AutoFixTestsDecision {
  const readiness = autoFixTestsReadiness(project);
  if (readiness.state !== 'ready') return { action: 'skip', reason: 'not_ready' };
  if (rec.environmentId !== readiness.environment.id) return { action: 'skip', reason: 'other_environment' };
  // A deploy that worked ends the loop, whoever pressed Deploy.
  if (rec.outcome === 'success') return state ? { action: 'reset' } : { action: 'skip', reason: 'not_a_failure' };
  if (deployAskedToRunAgain(rec)) return { action: 'skip', reason: 'run_again' };
  const failure = autoFixableFailure(rec);
  if (!failure) return { action: 'skip', reason: 'not_a_failure' };
  // Wait for the analysis: it names the failing tests the job is handed.
  if (failure.kind === 'fix' && rec.testReportPending) return { action: 'skip', reason: 'analysis_pending' };
  // A person already started a job from the run's panel.
  if (rec.filedTickets?.[failure.kind]) return { action: 'skip', reason: 'already_filed' };

  const current = state && state.environmentId === rec.environmentId ? state : null;
  if (current?.lastRecordId === rec.id) return { action: 'skip', reason: 'already_handled' };
  if (current?.stoppedAt) return { action: 'skip', reason: 'stopped' };
  if (current?.lastJobId && rec.commitSha && current.lastCommitSha === rec.commitSha && jobInProgress(current.lastJobId)) {
    return { action: 'skip', reason: 'fix_in_progress' };
  }
  if (current?.lastJobId) {
    const landedAt = current.lastFixLandedAt ?? null;
    const carriesFix = landedAt !== null && (
      rec.startedAt >= landedAt
      // The redeploy the fix's own landing starts may stamp its start in the
      // same instant the landing is recorded: it names the branch it ships.
      || (!!current.lastFixBranch && (rec.automatic?.branches ?? []).includes(current.lastFixBranch))
    );
    if (!carriesFix && jobInProgress(current.lastJobId)) return { action: 'skip', reason: 'fix_not_landed' };
  }
  const attempts = current?.attempts ?? 0;
  const maxAttempts = project.autoFixTests!.maxAttempts;
  if (attempts >= maxAttempts) return { action: 'stop', attempts };
  return { action: 'start', attempt: attempts + 1, failure };
}

/**
 * The write-up of a run whose tests failed (or were stopped partway): context,
 * the parsed report, and the captured test log. Shared by the Deploy tab's
 * "Start job to fix failures" / "Copy details" and by this automation, so a
 * fix job gets the same evidence however it was started.
 */
export function buildFixFailureDescription(rec: DeployRecord): string {
  const report = rec.testReport;
  const lines = (report?.failingTests ?? [])
    .map((t) => `- ${t.name}${t.file ? ` (${t.file})` : ''}: ${t.error}`)
    .join('\n');
  // A run stopped partway has no verdict — say so, so the agent reads the log
  // as "fix what had failed by then", not "the suite finished red".
  const context = haltedDuringTests(rec)
    ? `The test run for the deploy to ${rec.environmentName} was stopped partway, so the deploy never ran. Fix the failing tests in the output captured before it stopped.\n\n`
    : `The test command failed, blocking the deploy to ${rec.environmentName}.\n\n`;
  return (
    context +
    (report?.summary ? `${report.summary}\n\n` : '') +
    (lines ? `Failing tests:\n${lines}\n\n` : '') +
    `${testFixStandard(rec)}\n\n` +
    (rec.testLogTail ? `Test output (tail):\n\n\`\`\`\n${rec.testLogTail}\n\`\`\`` : '')
  );
}

/** The fix task's title — the same whether a person or the automation starts it. */
export function fixFailureTitle(rec: Pick<DeployRecord, 'environmentName'>): string {
  return `Fix failing tests blocking deploy to ${rec.environmentName}`;
}

/** The title of a task fixing a failed deploy command — the Deploy tab's button and the automation share it. */
export function deployFailureTitle(rec: Pick<DeployRecord, 'environmentName'>): string {
  return `Fix failed deploy to ${rec.environmentName}`;
}

/**
 * The brief of a fix the automation starts: the failure write-up, preceded by
 * where this job sits in the loop — so the coder knows nobody pressed a button,
 * how its work ships, and when earlier fixes did not make the deploy work.
 */
export function buildAutoFixTestsDescription(rec: DeployRecord, failure: AutoFixableFailure, attempt: number, maxAttempts: number): string {
  const what = failure.kind === 'fix' ? 'the tests failed on a deploy' : 'the deploy command failed on a deploy';
  const earlier = attempt > 1
    ? ` ${attempt - 1} earlier fix job${attempt - 1 === 1 ? '' : 's'} did not make the deploy work, so check what is still failing rather than assuming the earlier fix was right.`
    : '';
  return (
    `RunHQ started this job automatically (Fix failed deploys, attempt ${attempt} of ${maxAttempts}): ` +
    `${what} to ${rec.environmentName}${rec.commitSha ? ` at ${rec.commitSha.slice(0, 10)}` : ''}.${earlier} ` +
    'Once your fix is merged, the project deploys again.\n\n' +
    failure.description
  );
}

/**
 * A finished run that ended during its test phase WITHOUT a verdict: Stop (or
 * a Ctrl+C typed into the test terminal) cancelled it, or a server shutdown
 * interrupted it. The server keeps the output printed so far in `testLogTail`.
 */
export function haltedDuringTests(rec: DeployRecord): boolean {
  return rec.outcome !== 'running' && rec.phase === 'testing' && !rec.testOutcome;
}

/**
 * A run halted during its tests whose output, read after it stopped, shows
 * tests that had already failed — the only halted run with failures to fix.
 * Stopping is not failing: a run stopped with nothing failed (or one never
 * analyzed, like a run a restart cut off) offers no fix job.
 */
export function stoppedWithFailures(rec: DeployRecord): boolean {
  return haltedDuringTests(rec) && !rec.testReportPending && (rec.testReport?.failingTests.length ?? 0) > 0;
}
