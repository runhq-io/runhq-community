/**
 * AutoFixTestsService — Fix failed deploys (named for where it began: Fix
 * failed tests).
 *
 * When a deploy of the project's chosen environment fails — its tests or its
 * deploy command — this files a task with the failure and starts a job on it,
 * as the member who switched the setting on (the rules: `decideAutoFixTests`
 * in the protocol's autoFixTests.ts). With the rest of Automation on, that
 * closes a loop: the job's pull request merges (AutoMergeService), the merge
 * lands and deploys again (AutoDeployService). A successful deploy ends it;
 * the attempt cap stops a loop that does not converge.
 *
 * ## When it acts
 *
 * On `deploy:update` — the one event every run change goes through. A run
 * whose tests failed is acted on once its failure analysis has finished (the
 * record's `testReportPending` clears), so the job is handed the failing tests
 * by name, not just the raw log. That second update is also why the record id is kept:
 * the same run is reported several times (analysis, the ticket link this very
 * service writes), and it must start one job.
 *
 * Runs are handled one at a time per project, in order: a decision reads the
 * state the previous one wrote.
 */
import {
  activeDeployFixLoopOfEnvironment,
  buildAutoFixTestsDescription,
  decideAutoFixTests,
  DEPLOY_RUN_AGAIN_EXIT_CODE,
  type AutoFixableFailure,
  type AutomationActor,
  type AutoFixTestsState,
  type BaseBranchSyncedPayload,
  type DeployRecord,
  type DeployTicketKind,
  type Project,
} from '@runhq/server-protocol';

export interface AutoFixTestsProjectService {
  get(id: string): Project | null;
  setAutoFixTestsState(id: string, state: AutoFixTestsState | null): void;
}

export interface AutoFixTestsEventBus {
  on(event: 'deploy:update', listener: (payload: { projectId: string; record: DeployRecord }) => void): unknown;
  on(event: 'base-branch:synced', listener: (payload: BaseBranchSyncedPayload) => void): unknown;
  emit(event: 'project:change', project: Project, action: 'updated'): unknown;
}

/** A fix task filed and its job started. */
export interface StartedFix {
  todoId: string;
  jobId: string;
  /** The job's own branch, when it has one — how its merge landing is recognised. */
  branch?: string | null;
}

export interface AutoFixTestsDeps {
  projectService: AutoFixTestsProjectService;
  eventBus: AutoFixTestsEventBus;
  /** May this member still change the project's deploys (`manage_project`, the setting's own gate)? */
  mayAct(actor: AutomationActor): boolean;
  /** Is the job still around to finish its work — it exists and has not ended? */
  isJobInProgress(jobId: string): boolean;
  /** File the fix task as `actor` and start its job (on its own branch, so its pull request can merge). */
  startFix(input: { actor: AutomationActor; projectId: string; title: string; description: string }): Promise<StartedFix>;
  /** Remember the task on the run, as the Deploy tab's button does — the run then offers "View ticket". */
  linkTicket(input: { projectId: string; recordId: string; kind: DeployTicketKind; todoId: string }): Promise<unknown>;
  /** The task worked on a branch (its job's), to recognise the fix's merge landing. */
  todoIdOfBranch?: ((projectId: string, branch: string) => string | null) | null;
  now?: () => number;
}

export class AutoFixTestsService {
  /** Per project, the run being handled now — the next waits for it. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly deps: AutoFixTestsDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Subscribe. Call once. */
  start(): void {
    this.deps.eventBus.on('deploy:update', ({ projectId, record }) => { void this.onDeployUpdate(projectId, record); });
    this.deps.eventBus.on('base-branch:synced', (payload) => this.onBaseSynced(payload));
  }

  /**
   * Work landed on the base. When it is the latest fix's branch, record when:
   * only a deploy started after that carries the fix, and only such a run's
   * failure counts against it (`decideAutoFixTests`, `fix_not_landed`).
   */
  onBaseSynced(payload: BaseBranchSyncedPayload): void {
    if (payload.sync.outcome !== 'fast_forwarded' || !payload.branch) return;
    const state = this.deps.projectService.get(payload.projectId)?.autoFixTestsState ?? null;
    if (!state?.lastTodoId || state.lastFixLandedAt != null) return;
    if (this.deps.todoIdOfBranch?.(payload.projectId, payload.branch) !== state.lastTodoId) return;
    console.log(`[auto-fix-tests] ${payload.projectId}: fix ${payload.branch} landed on ${payload.sync.baseBranch} — the next deploy tests it`);
    this.persist(payload.projectId, { ...state, lastFixLandedAt: this.now() });
  }

  /** A run changed: decide what it means for the loop, after any run of the same project before it. */
  onDeployUpdate(projectId: string, record: DeployRecord): Promise<void> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.then(() => this.handle(projectId, record)).catch((err: unknown) => {
      console.error(`[auto-fix-tests] handling run ${record.id} of ${projectId} failed:`, err);
    });
    this.queues.set(projectId, next);
    void next.finally(() => { if (this.queues.get(projectId) === next) this.queues.delete(projectId); });
    return next;
  }

  /** Start counting again after it gave up (the settings' "Start again"). */
  reset(projectId: string): boolean {
    if (!this.deps.projectService.get(projectId)?.autoFixTestsState) return false;
    console.log(`[auto-fix-tests] ${projectId}: count reset by hand`);
    this.persist(projectId, null);
    return true;
  }

  private async handle(projectId: string, record: DeployRecord): Promise<void> {
    const project = this.deps.projectService.get(projectId);
    if (!project) return;
    // A job under "Deploy until it works" already owns this environment's
    // failures: they go back to it, and a second job would fight it.
    if (activeDeployFixLoopOfEnvironment(project, record.environmentId)) return;
    const state = project.autoFixTestsState ?? null;
    const decision = decideAutoFixTests(project, state, record, (jobId) => this.deps.isJobInProgress(jobId));

    switch (decision.action) {
      case 'skip':
        if (decision.reason === 'fix_in_progress' || decision.reason === 'stopped' || decision.reason === 'fix_not_landed' || decision.reason === 'run_again') {
          const why = decision.reason === 'stopped'
            ? 'it gave up earlier'
            : decision.reason === 'fix_not_landed'
              ? `fix job ${state?.lastJobId} has not landed yet, so this run does not carry it — no attempt spent`
              : decision.reason === 'run_again'
                ? `its deploy command asked to be run again (exit ${DEPLOY_RUN_AGAIN_EXIT_CODE}), so there is nothing to fix — no attempt spent`
                : `fix job ${state?.lastJobId} is still on this commit`;
          console.log(`[auto-fix-tests] ${record.environmentName} in ${projectId}: run ${record.id} failed, no new fix — ${why}`);
        }
        return;
      case 'reset':
        console.log(`[auto-fix-tests] ${record.environmentName} in ${projectId}: run ${record.id} deployed — after ${state?.attempts ?? 0} fix job(s); count reset`);
        this.persist(projectId, null);
        return;
      case 'stop':
        console.log(`[auto-fix-tests] ${record.environmentName} in ${projectId}: run ${record.id} failed again after ${decision.attempts} fix job(s) — giving up`);
        this.persist(projectId, { ...state!, lastRecordId: record.id, stoppedAt: this.now(), lastError: null });
        return;
      case 'start':
        await this.startFix(project, state, record, decision.attempt, decision.failure);
    }
  }

  private async startFix(project: Project, state: AutoFixTestsState | null, record: DeployRecord, attempt: number, failure: AutoFixableFailure): Promise<void> {
    const projectId = project.id;
    const config = project.autoFixTests!;
    const actor = config.armedBy!;
    const base: AutoFixTestsState = {
      environmentId: record.environmentId,
      attempts: state?.environmentId === record.environmentId ? state.attempts : 0,
      lastRecordId: record.id,
      lastCommitSha: state?.lastCommitSha ?? null,
      lastTodoId: state?.lastTodoId ?? null,
      lastJobId: state?.lastJobId ?? null,
      lastStartedAt: state?.lastStartedAt ?? null,
    };

    if (!this.deps.mayAct(actor)) {
      const lastError = `${actor.userName} can no longer manage this project's deploys, so no fix job was started. Switch Fix failed deploys off and on again as someone who can.`;
      console.warn(`[auto-fix-tests] ${record.environmentName} in ${projectId}: ${lastError}`);
      this.persist(projectId, { ...base, lastError });
      return;
    }

    // Claim the run before the slow part: a repeat report of it finds it handled.
    this.persist(projectId, { ...base, lastError: null });
    try {
      const started = await this.deps.startFix({
        actor,
        projectId,
        title: failure.title,
        description: buildAutoFixTestsDescription(record, failure, attempt, config.maxAttempts),
      });
      console.log(`[auto-fix-tests] ${record.environmentName} in ${projectId}: ${failure.kind === 'fix' ? 'tests' : 'deploy command'} failed on run ${record.id} — started fix ${attempt} of ${config.maxAttempts} (task ${started.todoId}, job ${started.jobId}) as ${actor.userName}`);
      this.persist(projectId, {
        ...base,
        attempts: attempt,
        lastCommitSha: record.commitSha ?? null,
        lastTodoId: started.todoId,
        lastJobId: started.jobId,
        lastStartedAt: this.now(),
        lastFixBranch: started.branch ?? null,
        lastFixLandedAt: null,
        lastError: null,
      });
      try {
        await this.deps.linkTicket({ projectId, recordId: record.id, kind: failure.kind, todoId: started.todoId });
      } catch (err) {
        // The job runs either way; the run's panel just keeps its button.
        console.warn(`[auto-fix-tests] could not link task ${started.todoId} to run ${record.id}:`, err);
      }
    } catch (err) {
      // Not an attempt: nothing was started. The run stays handled — retrying
      // the same failure on every report of it would only repeat the error.
      const lastError = `Could not start a fix job: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[auto-fix-tests] ${record.environmentName} in ${projectId}: ${lastError}`);
      this.persist(projectId, { ...base, lastError });
    }
  }

  /** Store where the loop stands and tell every viewer (the settings show it). */
  private persist(projectId: string, state: AutoFixTestsState | null): void {
    this.deps.projectService.setAutoFixTestsState(projectId, state);
    const project = this.deps.projectService.get(projectId);
    if (project) this.deps.eventBus.emit('project:change', project, 'updated');
  }
}
