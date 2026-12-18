/**
 * Fix what it blocks — an audit's automatic answer to the findings that
 * stopped a deploy.
 *
 * An audit with {@link DeployAudit.fixFindings} on, whose findings block a
 * deploy, files a task with those findings (the same brief the run's "Start
 * job to fix findings" button writes) and starts a job on it, as the member who
 * switched it on. When the fix can ship by itself (a linked repository, an
 * environment that deploys the branch fixes merge into), the job runs under
 * "Deploy until it works" (deployFixLoop.ts): its pull request merges, the
 * environment deploys again, the audits run again, and a deploy that is still
 * blocked goes back to the same job — up to that loop's own cap.
 *
 * The rules live here because the workspace that starts the jobs and the
 * settings page that explains them read the same ones.
 */
import { blockingDeployAuditFindings, buildDeployAuditFixDescription, type DeployAudit, type DeployAuditRun } from './deployAudits.js';
import { deployFixLoopReadiness, type DeployFixLoop } from './deployFixLoop.js';
import type { AutomationActor } from './autoFixTests.js';
// Used only when called, so this cycle with the index is safe.
import { deployAuditTicketKind } from './index.js';
import type { DeployEnvironment, DeployRecord } from './index.js';

type AuditFixProject = {
  deployConfig?: { environments: DeployEnvironment[]; audits?: DeployAudit[] } | null;
  deployFixLoops?: DeployFixLoop[] | null;
  github?: unknown;
  baseBranch?: string | null;
};

/**
 * The fixers of a saved config: each audit's {@link DeployAudit.fixArmedBy},
 * decided by the workspace — never by what the client sent. An audit that
 * already fixed keeps who armed it; one switched on now is armed by `actor`;
 * one switched off loses it. Null `actor` (nobody signed in) arms nothing.
 */
export function stampDeployAuditFixers(
  incoming: readonly DeployAudit[] | null | undefined,
  stored: readonly DeployAudit[] | null | undefined,
  actor: AutomationActor | null,
): DeployAudit[] | undefined {
  if (!incoming) return undefined;
  return incoming.map((audit) => {
    const rest: DeployAudit = { ...audit };
    delete rest.fixArmedBy;
    if (audit.fixFindings !== true) return rest;
    const before = stored?.find((s) => s.id === audit.id);
    const armedBy = before?.fixFindings === true && before.fixArmedBy ? before.fixArmedBy : actor;
    return armedBy ? { ...rest, fixArmedBy: armedBy } : rest;
  });
}

/** Audits switched on to fix, that nobody armed — a save without a signed-in member. */
export function deployAuditsMissingFixer(audits: readonly DeployAudit[] | null | undefined): DeployAudit[] {
  return (audits ?? []).filter((a) => a.fixFindings === true && a.blockAt !== null && !a.fixArmedBy);
}

/**
 * What a deploy run means for an audit's fixing.
 *
 *  - `start` — start a job on `audit`'s findings as `actor`; `loop` = it runs
 *              under "Deploy until it works" (the fix ships by itself).
 *  - `skip`  — nothing to do, and why (logged).
 */
export type DeployAuditFixDecision =
  | { action: 'start'; audit: DeployAuditRun; actor: AutomationActor; loop: boolean }
  | {
      action: 'skip';
      reason:
        | 'not_blocked'
        | 'fix_off'
        | 'no_actor'
        | 'already_filed'
        | 'loop_owns_it'
        | 'loop_stopped'
        | 'fix_in_progress';
    };

/**
 * Decide what a run means. Pure: `history` is the project's deploy runs and
 * `taskInProgress` answers whether a task's job is still around to finish.
 *
 * A job already at work on this audit's findings for the environment — the
 * automation's or one a person started from a run's button — is the fix: a
 * second job on the same findings would fight it. So is a running "Deploy
 * until it works" loop on the environment. A loop that gave up on this
 * audit's findings waits for a person to dismiss it, so a fix that does not
 * converge does not restart forever; one that gave up on other work does not
 * hold this audit back.
 */
export function decideDeployAuditFix(
  project: AuditFixProject,
  rec: DeployRecord,
  history: readonly DeployRecord[],
  taskInProgress: (todoId: string) => boolean,
): DeployAuditFixDecision {
  if (rec.outcome !== 'failure' || rec.interrupted || rec.phase !== 'auditing') return { action: 'skip', reason: 'not_blocked' };
  // A run holds at most one blocking audit: the first that blocks ends the run
  // and every audit after it is `skipped` (DeployService.runAuditPhase). So
  // the run's fix is that audit's — the others never ran. Findings block; an
  // audit that could not answer gives a fix job nothing to fix.
  const audit = rec.audits?.find((a) => a.outcome === 'blocked' && blockingDeployAuditFindings(a.blockAt, a.findings ?? []).length > 0);
  if (!audit) return { action: 'skip', reason: 'not_blocked' };
  const configured = project.deployConfig?.audits?.find((a) => a.id === audit.auditId);
  if (!configured?.fixFindings || configured.blockAt === null) return { action: 'skip', reason: 'fix_off' };
  if (!configured.fixArmedBy) return { action: 'skip', reason: 'no_actor' };
  const kind = deployAuditTicketKind(audit.auditId);
  if (rec.filedTickets?.[kind]) return { action: 'skip', reason: 'already_filed' };
  // The tasks filed for this audit's findings on this environment, before this run.
  const filedForAudit = new Set(history.flatMap((r) => {
    const todoId = r.id !== rec.id && r.environmentId === rec.environmentId ? r.filedTickets?.[kind] : undefined;
    return todoId ? [todoId] : [];
  }));
  const loop = project.deployFixLoops?.find((l) => l.environmentId === rec.environmentId);
  // A running loop owns every failure of its environment, audits' included
  // (DeployFixLoopService hands them back to its job). One that gave up holds
  // back only the findings it gave up on — this audit's; a stopped loop of
  // other work is replaced when this fix arms its own.
  if (loop && !loop.stoppedAt) return { action: 'skip', reason: 'loop_owns_it' };
  if (loop?.stoppedAt && filedForAudit.has(loop.todoId)) return { action: 'skip', reason: 'loop_stopped' };
  const working = [...filedForAudit].some((todoId) => taskInProgress(todoId));
  if (working) return { action: 'skip', reason: 'fix_in_progress' };
  return {
    action: 'start',
    audit,
    actor: configured.fixArmedBy,
    loop: deployFixLoopReadiness(project, rec.environmentId).state === 'ready',
  };
}

/** The brief of a fix the automation starts: who started it and why, then the findings. */
export function buildAutoDeployAuditFixDescription(rec: DeployRecord, audit: DeployAuditRun): string {
  return (
    `RunHQ started this job automatically (${audit.name} audit › Fix what it blocks): ` +
    `its findings blocked the deploy to ${rec.environmentName}${rec.commitSha ? ` at ${rec.commitSha.slice(0, 10)}` : ''}.\n\n` +
    buildDeployAuditFixDescription(rec, audit)
  );
}
