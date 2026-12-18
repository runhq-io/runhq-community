/**
 * DeployAuditFixService — an audit's "Fix what it blocks" (rules:
 * deployAuditFix.ts in the protocol).
 *
 * When an audit with it on blocks a deploy, this files the blocking findings
 * as a task and starts a job on it, as the member who switched it on. When the
 * fix can ship by itself the job is put under "Deploy until it works"
 * (DeployFixLoopService), which merges it, deploys again and — when the audit
 * still blocks — hands the new findings back to the same job.
 *
 * ## When it acts
 *
 * On `deploy:update`, for a finished run stopped in its audit phase. The same
 * run is reported several times (the ticket link this service writes is one),
 * so runs are handled one at a time per project and decided on the run as
 * stored now, not the event's snapshot: once its ticket is linked, a later
 * report finds it filed. A run acted on whose job could not start (so nothing
 * was linked) is remembered for as long as the project's history keeps it.
 */
import {
  buildAutoDeployAuditFixDescription,
  buildDeployFixLoopBrief,
  decideDeployAuditFix,
  deployAuditFixTitle,
  deployAuditTicketKind,
  withDeployFixLoopBrief,
  type AutomationActor,
  type DeployRecord,
  type DeployTicketKind,
  type Project,
} from '@runhq/server-protocol';
import type { StartedFix } from './AutoFixTestsService.js';

export interface DeployAuditFixDeps {
  projectService: { get(id: string): Project | null };
  eventBus: {
    on(event: 'deploy:update', listener: (payload: { projectId: string; record: DeployRecord }) => void): unknown;
  };
  /** The project's deploy runs. */
  history(projectId: string): DeployRecord[];
  /** Is the task's job still around to finish its work — it exists and has not ended? */
  isTaskInProgress(todoId: string): boolean;
  /** May this member still change the project's deploys (`manage_project`, what saving the setting needed)? */
  mayAct(actor: AutomationActor): boolean;
  /** File the fix task as `actor` and start its job on its own branch. */
  startFix(input: { actor: AutomationActor; projectId: string; title: string; description: string }): Promise<StartedFix>;
  /** Remember the task on the run — the run then offers "View ticket", not another job. */
  linkTicket(input: { projectId: string; recordId: string; kind: DeployTicketKind; todoId: string }): Promise<unknown>;
  /** Put the job under "Deploy until it works" for the environment. */
  armLoop(input: { projectId: string; environmentId: string; todoId: string; actor: AutomationActor }): unknown;
}

export class DeployAuditFixService {
  private readonly queues = new Map<string, Promise<void>>();
  /** Per project, the runs acted on — pruned to the runs its deploy history still keeps. */
  private readonly handled = new Map<string, Set<string>>();

  constructor(private readonly deps: DeployAuditFixDeps) {}

  /** Subscribe. Call once. */
  start(): void {
    this.deps.eventBus.on('deploy:update', ({ projectId, record }) => { void this.onDeployUpdate(projectId, record); });
  }

  /** A run changed: decide what it means, after any run of the same project before it. */
  onDeployUpdate(projectId: string, record: DeployRecord): Promise<void> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.then(() => this.handle(projectId, record)).catch((err: unknown) => {
      console.error(`[audit-fix] handling run ${record.id} of ${projectId} failed:`, err);
    });
    this.queues.set(projectId, next);
    void next.finally(() => { if (this.queues.get(projectId) === next) this.queues.delete(projectId); });
    return next;
  }

  /** The project's acted-on runs, keeping only those its history still holds (it is capped). */
  private handledRuns(projectId: string, history: readonly DeployRecord[]): Set<string> {
    const kept = new Set(history.map((r) => r.id));
    const handled = new Set([...(this.handled.get(projectId) ?? [])].filter((id) => kept.has(id)));
    if (handled.size) this.handled.set(projectId, handled);
    else this.handled.delete(projectId);
    return handled;
  }

  private async handle(projectId: string, reported: DeployRecord): Promise<void> {
    const project = this.deps.projectService.get(projectId);
    if (!project) return;
    const history = this.deps.history(projectId);
    const handled = this.handledRuns(projectId, history);
    const record = history.find((r) => r.id === reported.id);
    // Gone from history (or never stored): nothing to link a fix to.
    if (!record || handled.has(record.id)) return;
    const decision = decideDeployAuditFix(project, record, history, (todoId) => this.deps.isTaskInProgress(todoId));
    if (decision.action === 'skip') {
      if (decision.reason !== 'not_blocked' && decision.reason !== 'fix_off' && decision.reason !== 'already_filed') {
        console.log(`[audit-fix] ${record.environmentName} in ${projectId}: run ${record.id} blocked by an audit, no fix job — ${decision.reason}`);
      }
      return;
    }

    const { audit, actor, loop } = decision;
    // Claim the run before the slow part: a repeat report of it finds it handled.
    handled.add(record.id);
    this.handled.set(projectId, handled);
    if (!this.deps.mayAct(actor)) {
      console.warn(`[audit-fix] ${record.environmentName} in ${projectId}: ${actor.userName} can no longer manage this project's deploys — no fix job for the ${audit.name} audit`);
      return;
    }
    try {
      const description = buildAutoDeployAuditFixDescription(record, audit);
      const started = await this.deps.startFix({
        actor,
        projectId,
        title: deployAuditFixTitle(record, audit),
        description: loop ? withDeployFixLoopBrief(description, buildDeployFixLoopBrief(record.environmentName)) : description,
      });
      if (loop) this.deps.armLoop({ projectId, environmentId: record.environmentId, todoId: started.todoId, actor });
      console.log(`[audit-fix] ${record.environmentName} in ${projectId}: the ${audit.name} audit blocked run ${record.id} — started task ${started.todoId}, job ${started.jobId} as ${actor.userName}${loop ? ', deploying until it works' : ''}`);
      await this.deps.linkTicket({ projectId, recordId: record.id, kind: deployAuditTicketKind(audit.auditId), todoId: started.todoId }).catch((err: unknown) => {
        // The job runs either way; the run's panel just keeps its button.
        console.warn(`[audit-fix] could not link task ${started.todoId} to run ${record.id}:`, err);
      });
    } catch (err) {
      // The run stays handled: retrying the same run on every report would only repeat the error.
      console.warn(`[audit-fix] ${record.environmentName} in ${projectId}: could not start a fix job for the ${audit.name} audit:`, err);
    }
  }
}
