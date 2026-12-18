/**
 * "Deploy until it works" — the box on the New job dialog when a job is started
 * from a failed deploy.
 *
 * Ticking it is the consent for the job's fixes to ship: its pull request merges
 * (audits still gate), the merge redeploys that environment at once, and a
 * failure of that deploy goes back to the SAME job with the new output, so it
 * keeps what it learned. It ends when a deploy carrying the fix succeeds, when
 * someone stops it, or after {@link DEPLOY_FIX_LOOP_MAX_FAILURES} failed deploys.
 *
 * Someone may pause it instead — when the next try cannot work until a person
 * does something outside the code (a store dashboard, a credential). Paused, the
 * job's rounds neither merge nor deploy by themselves and no run is judged, but
 * the job, its failures and its hold on the environment stay, so Resume goes on
 * where it was.
 *
 * Fix failed deploys (autoFixTests.ts) is the standing setting that starts its
 * own jobs for a chosen environment's failures; this is one job, on request, for any failure.
 *
 * The rules live here because the workspace that acts on them and the screens
 * that explain them read the same ones.
 */
import { buildDeployFailureDescription } from './deployFixBrief.js';
import { buildDeployAuditFixDescription, deployAuditOutcomeBlocks } from './deployAudits.js';
// Used only when called, so this cycle with the index is safe.
import { deployAuditTicketKind } from './index.js';
import { buildFixFailureDescription, deployAskedToRunAgain, isTestGatedFailure, type AutomationActor } from './autoFixTests.js';
import { testFixRedeployReadiness } from './autoDeploy.js';
import type { DeployEnvironment, DeployRecord, DeployTicketKind } from './index.js';

/** Failed deploys before it gives up: a loop that does not converge must not run forever. */
export const DEPLOY_FIX_LOOP_MAX_FAILURES = 5;

/**
 * Deploys in a row the deploy command may ask to run again (exit
 * {@link DEPLOY_RUN_AGAIN_EXIT_CODE}) before the next such run goes to the job
 * as a failure: a command that always asks must not run forever either.
 */
export const DEPLOY_FIX_LOOP_MAX_RUN_AGAIN = 3;

export interface DeployFixLoop {
  environmentId: string;
  /** The job's task: how its branch's merge is recognised, and how the job is found. */
  todoId: string;
  /** Who ticked the box. Failures go back to the job on their authority. */
  armedBy: AutomationActor;
  startedAt: number;
  /** Failed deploys since it started. */
  failures: number;
  /** Deploys in a row the deploy command asked to run again. Back to 0 at any other verdict. */
  runAgain?: number;
  /** The last run acted on: a run is reported several times and must count once. */
  lastRecordId: string | null;
  /** When that run failed. Runs started before this say nothing about the fix since. */
  lastFailureAt: number | null;
  /** When the job's latest round reached the base. Null while it has not. */
  landedAt: number | null;
  /** The job's branch, known from when it first landed. */
  branch: string | null;
  /** The commit the job last declared ready with nothing to merge — that round's redeploy has been started. */
  lastEmptyRoundHead?: string | null;
  /** Set while someone has it paused: nothing merges, deploys or counts by itself until resumed. */
  pausedAt?: number | null;
  /** Who paused it, by name, for the status line. */
  pausedBy?: string | null;
  /** Set when it gave up or could not go on. The note stays until dismissed. */
  stoppedAt?: number | null;
  stopReason?: string | null;
}

export function readDeployFixLoops(raw: unknown): DeployFixLoop[] {
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const loops: DeployFixLoop[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const actor = (r.armedBy ?? null) as Partial<AutomationActor> | null;
    const environmentId = str(r.environmentId);
    const todoId = str(r.todoId);
    const userId = str(actor?.userId);
    if (!environmentId || !todoId || !userId) continue;
    loops.push({
      environmentId,
      todoId,
      armedBy: { userId, userName: str(actor?.userName) ?? userId },
      startedAt: num(r.startedAt) ?? 0,
      failures: num(r.failures) ?? 0,
      runAgain: num(r.runAgain) ?? 0,
      lastRecordId: str(r.lastRecordId),
      lastFailureAt: num(r.lastFailureAt),
      landedAt: num(r.landedAt),
      branch: str(r.branch),
      lastEmptyRoundHead: str(r.lastEmptyRoundHead),
      pausedAt: num(r.pausedAt),
      pausedBy: str(r.pausedBy),
      stoppedAt: num(r.stoppedAt),
      stopReason: str(r.stopReason),
    });
  }
  return loops;
}

type WithLoops = { deployFixLoops?: DeployFixLoop[] | null };

/** Neither stopped nor paused: it acts by itself. */
export function deployFixLoopIsRunning(loop: DeployFixLoop): boolean {
  return !loop.stoppedAt && !loop.pausedAt;
}

/** The running loop of a task: its merges are trusted and redeploy at once. A paused one's are not. */
export function activeDeployFixLoopOfTask(project: WithLoops, todoId: string | null | undefined): DeployFixLoop | null {
  if (!todoId) return null;
  return project.deployFixLoops?.find((l) => l.todoId === todoId && deployFixLoopIsRunning(l)) ?? null;
}

/** A task's loop as its job shows it: running, paused, or stopped and not yet dismissed. */
export function deployFixLoopOfTask(project: WithLoops, todoId: string | null | undefined): DeployFixLoop | null {
  if (!todoId) return null;
  return project.deployFixLoops?.find((l) => l.todoId === todoId) ?? null;
}

/**
 * The loop holding an environment, running or paused: a failure there is already
 * this job's. A pause keeps the hold — otherwise Fix failed deploys would start
 * another job for the very failure the person paused on.
 */
export function activeDeployFixLoopOfEnvironment(project: WithLoops, environmentId: string): DeployFixLoop | null {
  return project.deployFixLoops?.find((l) => l.environmentId === environmentId && !l.stoppedAt) ?? null;
}

/** Whether a job's fix to this environment can ship by itself, and if not, why — the box says so. */
export type DeployFixLoopReadiness =
  | { state: 'ready'; environment: DeployEnvironment }
  | { state: 'not_linked' }
  /** Linked, but no branch to merge into has been resolved. */
  | { state: 'no_base_branch' }
  | { state: 'environment_missing' }
  | { state: 'no_command' }
  | { state: 'branch_mismatch' };

export function deployFixLoopReadiness(
  project: { deployConfig?: { environments: DeployEnvironment[] } | null; github?: unknown; baseBranch?: string | null },
  environmentId: string,
): DeployFixLoopReadiness {
  if (!project.github) return { state: 'not_linked' };
  if (!project.baseBranch) return { state: 'no_base_branch' };
  const r = testFixRedeployReadiness(project, environmentId, project.baseBranch);
  return r.state === 'ready' ? { state: 'ready', environment: r.environment } : { state: r.state };
}

/** Why the box cannot be ticked, in words a person can act on. */
export const DEPLOY_FIX_LOOP_NOT_READY: Record<Exclude<DeployFixLoopReadiness['state'], 'ready'>, string> = {
  not_linked: 'Needs a GitHub repository: the fix ships through a pull request.',
  no_base_branch: 'Needs a base branch for this project: the fix has nothing to merge into. Set one in the GitHub settings.',
  environment_missing: 'That deploy environment no longer exists.',
  no_command: 'That environment has no deploy command.',
  branch_mismatch: "That environment deploys a different branch from the one fixes merge into.",
};

/**
 * What a finished run means for the loop.
 *
 *  - `succeeded` — a deploy carrying the fix worked: done.
 *  - `send_back` — it failed: the job gets the new output.
 *  - `redeploy`  — a restart cut it off: no verdict, so run it again.
 *  - `run_again` — its deploy command asked to be run again (exit 75): no verdict either, and no
 *                  failure spent — unless it has asked {@link DEPLOY_FIX_LOOP_MAX_RUN_AGAIN} times in
 *                  a row, when the next such run is a failure for the job to look at.
 *  - `give_up`   — it failed with every try spent.
 *  - `stopped`   — a person stopped the deploy carrying the fix.
 *  - `ignore`    — it says nothing about the fix.
 */
export type DeployFixLoopDecision =
  | { action: 'succeeded' }
  | { action: 'send_back'; failures: number }
  | { action: 'redeploy'; failures: number }
  | { action: 'run_again'; runAgain: number }
  | { action: 'give_up'; failures: number }
  | { action: 'stopped' }
  | { action: 'ignore' };

export function decideDeployFixLoop(loop: DeployFixLoop, rec: DeployRecord): DeployFixLoopDecision {
  if (!deployFixLoopIsRunning(loop) || rec.environmentId !== loop.environmentId || rec.outcome === 'running') return { action: 'ignore' };
  if (rec.id === loop.lastRecordId) return { action: 'ignore' };
  if (rec.startedAt < loop.startedAt || (loop.lastFailureAt !== null && rec.startedAt < loop.lastFailureAt)) return { action: 'ignore' };
  // Wait for the analysis: it names the failing tests the job is handed.
  if (rec.testReportPending) return { action: 'ignore' };

  const landed = loop.landedAt !== null && (
    rec.startedAt >= loop.landedAt
    // The redeploy may stamp its start in the instant the landing is recorded.
    || (!!loop.branch && (rec.automatic?.branches ?? []).includes(loop.branch))
  );
  // Someone else's merge deploying says nothing about the fix. A person pressing
  // Deploy does ask: they may have fixed it by hand (a credential, a setting).
  const judged = landed || !rec.automatic;
  if (!judged) return { action: 'ignore' };

  if (rec.outcome === 'success') return { action: 'succeeded' };
  if (rec.outcome === 'cancelled') return landed ? { action: 'stopped' } : { action: 'ignore' };
  const failures = loop.failures + 1;
  const spent = failures >= DEPLOY_FIX_LOOP_MAX_FAILURES;
  // A run a restart cut off is decided first: its recorded exit says nothing, so it is never a
  // request to run again (deployAskedToRunAgain refuses it too), only a failure to run again or give up on.
  if (rec.interrupted) {
    if (spent) return { action: 'give_up', failures };
    return landed ? { action: 'redeploy', failures } : { action: 'ignore' };
  }
  const runAgain = (loop.runAgain ?? 0) + 1;
  if (deployAskedToRunAgain(rec) && runAgain <= DEPLOY_FIX_LOOP_MAX_RUN_AGAIN) return { action: 'run_again', runAgain };
  if (spent) return { action: 'give_up', failures };
  return { action: 'send_back', failures };
}

/** The audit that stopped a run, if one did. */
function blockingAudit(rec: DeployRecord) {
  return rec.phase === 'auditing' ? rec.audits?.find((a) => deployAuditOutcomeBlocks(a)) ?? null : null;
}

/** A failed run as a job needs it, and the ticket slot it belongs in. */
export function deployRunFailureBrief(rec: DeployRecord): { kind: DeployTicketKind; description: string } {
  if (isTestGatedFailure(rec)) return { kind: 'fix', description: buildFixFailureDescription(rec) };
  const audit = blockingAudit(rec);
  if (audit) return { kind: deployAuditTicketKind(audit.auditId), description: buildDeployAuditFixDescription(rec, audit) };
  return { kind: 'deploy', description: buildDeployFailureDescription(rec) };
}

/** Told to the job at the start, so it knows how its work ships and what comes back. */
export function buildDeployFixLoopBrief(environmentName: string): string {
  return (
    `Deploy until it works is on for ${environmentName}. Do not run this deploy yourself. ` +
    'When you finish a round (commit, push, mark ready for review), RunHQ merges your pull request once it passes any audit and deploys again. ' +
    'If nothing needs merging (the failure was outside the code), mark ready for review anyway and RunHQ deploys again. ' +
    `A failed deploy's output comes back to you here, up to ${DEPLOY_FIX_LOOP_MAX_FAILURES} failed deploys in all.`
  );
}

/** The brief a ticked box files: how the work ships, then what was typed. */
export function withDeployFixLoopBrief(description: string, brief: string | null | undefined): string {
  return brief ? `${brief}\n\n${description}` : description;
}

/** What the job is told when a deploy carrying its fix failed. */
export function buildDeployFixLoopFollowup(rec: DeployRecord, failures: number): string {
  return (
    `Your fix merged and the deploy to ${rec.environmentName} ran${rec.commitSha ? ` at ${rec.commitSha.slice(0, 10)}` : ''}, but it failed ` +
    `(failed deploy ${failures} of ${DEPLOY_FIX_LOOP_MAX_FAILURES}). ` +
    'Your earlier work is on the base branch, so fetch it and merge it into your branch first. ' +
    'Then finish the round as before: commit, push, mark ready for review.\n\n' +
    deployRunFailureBrief(rec).description
  );
}

/** The line the Deploy tab shows while it runs or after it stopped. */
export function deployFixLoopStatus(loop: DeployFixLoop, environmentName: string): string {
  if (loop.stoppedAt) return `Deploy until it works stopped for ${environmentName}: ${loop.stopReason ?? 'it could not go on'}`;
  const tries = loop.failures > 0 ? ` · ${loop.failures} of ${DEPLOY_FIX_LOOP_MAX_FAILURES} deploys failed` : '';
  if (loop.pausedAt) return `Deploy until it works paused for ${environmentName}${loop.pausedBy ? ` by ${loop.pausedBy}` : ''}${tries}`;
  return `Deploying ${environmentName} until it works${tries}`;
}
