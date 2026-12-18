/**
 * DeployFixLoopService — "Deploy until it works" (rules: deployFixLoop.ts in the
 * protocol).
 *
 * A person ticks the box when starting a job from a failed deploy. From then on:
 *
 *   job finishes a round → AutoMergeService merges it → the base moves →
 *   AutoDeployService redeploys the environment → this service reads the result.
 *
 * Success ends it. A failure goes back to the same job with the new output. A
 * round with nothing to merge (the failure was outside the code) has no landing
 * to redeploy it, so this service starts that deploy itself.
 *
 * Paused (pause/resume), nothing merges, deploys or counts by itself; Resume goes
 * on where it was, and picks up a round the job finished meanwhile.
 *
 * Runs are handled one at a time per project: a decision reads the state the
 * previous one wrote.
 */
import {
  activeDeployFixLoopOfTask,
  buildDeployFixLoopFollowup,
  decideDeployFixLoop,
  deployFixLoopIsRunning,
  DEPLOY_FIX_LOOP_MAX_RUN_AGAIN,
  DEPLOY_RUN_AGAIN_EXIT_CODE,
  deployRunFailureBrief,
  type AutomationActor,
  type BaseBranchSyncedPayload,
  type DeployFixLoop,
  type DeployRecord,
  type DeployTicketKind,
  type Job,
  type Project,
} from '@runhq/server-protocol';

export interface DeployFixLoopProjectService {
  get(id: string): Project | null;
  setDeployFixLoops(id: string, loops: DeployFixLoop[]): void;
}

export interface DeployFixLoopEventBus {
  on(event: 'deploy:update', listener: (payload: { projectId: string; record: DeployRecord }) => void): unknown;
  on(event: 'base-branch:synced', listener: (payload: BaseBranchSyncedPayload) => void): unknown;
  on(event: 'job:change', listener: (job: Job, action: string) => void): unknown;
  emit(event: 'project:change', project: Project, action: 'updated'): unknown;
}

export interface DeployFixLoopDeps {
  projectService: DeployFixLoopProjectService;
  eventBus: DeployFixLoopEventBus;
  /** May this member still change the project's deploys? (`manage_project`, what ticking the box needed.) */
  mayAct(actor: AutomationActor): boolean;
  todoIdOfBranch(projectId: string, branch: string): string | null;
  /**
   * Put a message to the loop's job and wake its coder. Returns why it could not
   * (the job is gone, its session was ended, no run could start), or null.
   */
  sendToJob(input: { projectId: string; loop: DeployFixLoop; instruction: string }): Promise<string | null>;
  /** Leave a line in the job's chat without waking its coder. Best-effort. */
  noteToJob(input: { projectId: string; loop: DeployFixLoop; note: string }): void;
  linkTicket(input: { projectId: string; recordId: string; kind: DeployTicketKind; todoId: string }): Promise<unknown>;
  /** The loop's job as it stands, to pick up a round it finished while paused. */
  jobOfTask(projectId: string, todoId: string): Pick<Job, 'id' | 'projectId' | 'todoId' | 'gitBranch' | 'readyHeadSha'> | null;
  /** Does the branch hold nothing the base lacks? */
  nothingToLand(projectId: string, branch: string): Promise<boolean>;
  isRunning(projectId: string, environmentId: string): boolean;
  /** Deploy the environment again, carrying the job's branch. */
  redeploy(input: { projectId: string; environmentId: string; branch: string | null; at: number }): Promise<unknown>;
  /** Every project on this server, and the environment's newest run: what a restart may have left unread. */
  listProjects(): Project[];
  latestRun(projectId: string, environmentId: string): DeployRecord | null;
  now?: () => number;
}

export class DeployFixLoopService {
  private readonly queues = new Map<string, Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly deps: DeployFixLoopDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Subscribe. Call once. */
  start(): void {
    const { eventBus } = this.deps;
    eventBus.on('deploy:update', ({ projectId, record }) => { void this.onDeployUpdate(projectId, record); });
    eventBus.on('base-branch:synced', (payload) => this.onBaseSynced(payload));
    eventBus.on('job:change', (job, action) => { if (action === 'updated') void this.onJobChange(job); });
    // A run the last shutdown cut off was reported before anything here listened.
    for (const project of this.deps.listProjects()) {
      for (const loop of project.deployFixLoops ?? []) {
        const run = !deployFixLoopIsRunning(loop) ? null : this.deps.latestRun(project.id, loop.environmentId);
        if (run) void this.onDeployUpdate(project.id, run);
      }
    }
  }

  /** The box was ticked. One per environment: a new job takes over from an earlier one. */
  arm(input: { projectId: string; environmentId: string; todoId: string; actor: AutomationActor }): Project | null {
    const { projectId, environmentId, todoId, actor } = input;
    const others = this.loops(projectId).filter((l) => l.environmentId !== environmentId);
    console.log(`[deploy-fix-loop] ${projectId}: ${actor.userName} armed it for ${environmentId} on task ${todoId}`);
    return this.persist(projectId, [...others, {
      environmentId, todoId, armedBy: actor, startedAt: this.now(), failures: 0,
      lastRecordId: null, lastFailureAt: null, landedAt: null, branch: null,
    }]);
  }

  /**
   * Hold it: the job's rounds stop merging and deploying by themselves, and no
   * run counts, until {@link resume}. The job, its failures and its hold on the
   * environment stay. Null when there is no running loop to pause.
   */
  pause(input: { projectId: string; environmentId: string; by: string }): Project | null {
    const { projectId, environmentId, by } = input;
    const loop = this.loops(projectId).find((l) => l.environmentId === environmentId);
    if (!loop || !deployFixLoopIsRunning(loop)) return null;
    console.log(`[deploy-fix-loop] ${projectId}: ${by} paused it for ${environmentId}`);
    const project = this.update(projectId, loop, { pausedAt: this.now(), pausedBy: by });
    this.deps.noteToJob({
      projectId, loop,
      note: `${by} paused Deploy until it works. Rounds you finish will not merge or deploy by themselves until it is resumed.`,
    });
    return project;
  }

  /**
   * Go on where it was. A round the job declared ready while paused is picked up:
   * auto-merge judges its branch again (the loop is part of what it watches), and
   * one with nothing to merge is deployed here. Null when there is no paused loop.
   */
  resume(input: { projectId: string; environmentId: string; by: string }): Project | null {
    const { projectId, environmentId, by } = input;
    const loop = this.loops(projectId).find((l) => l.environmentId === environmentId);
    if (!loop || loop.stoppedAt || !loop.pausedAt) return null;
    console.log(`[deploy-fix-loop] ${projectId}: ${by} resumed it for ${environmentId}`);
    const project = this.update(projectId, loop, { pausedAt: null, pausedBy: null });
    this.deps.noteToJob({ projectId, loop, note: `${by} resumed Deploy until it works.` });
    const job = this.deps.jobOfTask(projectId, loop.todoId);
    if (job) void this.onJobChange(job);
    return project;
  }

  /** Stop it, or dismiss the note of one that stopped. */
  remove(projectId: string, environmentId: string): Project | null {
    console.log(`[deploy-fix-loop] ${projectId}: removed for ${environmentId}`);
    return this.persist(projectId, this.loops(projectId).filter((l) => l.environmentId !== environmentId));
  }

  /** The job's work reached the base: only a deploy from now on carries it. */
  onBaseSynced(payload: BaseBranchSyncedPayload): void {
    if (payload.sync.outcome !== 'fast_forwarded' || !payload.branch) return;
    const { projectId, branch } = payload;
    const todoId = this.deps.todoIdOfBranch(projectId, branch);
    // A paused loop's job may still land by a person's hand: a deploy after resuming carries it.
    const loop = this.deps.projectService.get(projectId) && todoId
      ? this.loops(projectId).find((l) => l.todoId === todoId && !l.stoppedAt)
      : null;
    if (!loop) return;
    console.log(`[deploy-fix-loop] ${projectId}: ${branch} landed — the next deploy of ${loop.environmentId} carries it`);
    this.update(projectId, loop, { landedAt: this.now(), branch });
  }

  /** A run changed: decide what it means, after any run of the same project before it. */
  onDeployUpdate(projectId: string, record: DeployRecord): Promise<void> {
    return this.enqueue(projectId, () => this.handleRun(projectId, record), `run ${record.id}`);
  }

  /**
   * The job declared a round ready. A round with nothing to merge never lands,
   * so no deploy would follow: start it here. Each declared commit only once.
   */
  onJobChange(job: Pick<Job, 'id' | 'projectId' | 'todoId' | 'gitBranch' | 'readyHeadSha'>): Promise<void> {
    const { projectId, todoId, gitBranch: branch, readyHeadSha: head } = job;
    if (!projectId || !todoId || !branch || !head) return Promise.resolve();
    const project = this.deps.projectService.get(projectId);
    if (!project || !activeDeployFixLoopOfTask(project, todoId)) return Promise.resolve();
    return this.enqueue(projectId, async () => {
      const loop = this.loops(projectId).find((l) => l.todoId === todoId && deployFixLoopIsRunning(l));
      if (!loop || loop.lastEmptyRoundHead === head || this.deps.isRunning(projectId, loop.environmentId)) return;
      if (!(await this.deps.nothingToLand(projectId, branch))) return;
      console.log(`[deploy-fix-loop] ${projectId}: job ${job.id} declared ${head.slice(0, 10)} ready with nothing to merge — deploying ${loop.environmentId} again`);
      const at = this.now();
      this.update(projectId, loop, { lastEmptyRoundHead: head, landedAt: at, branch });
      await this.redeployOrStop(projectId, { ...loop, landedAt: at, branch });
    }, `job ${job.id}`);
  }

  private enqueue(projectId: string, work: () => Promise<void>, what: string): Promise<void> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.then(work).catch((err: unknown) => {
      console.error(`[deploy-fix-loop] handling ${what} of ${projectId} failed:`, err);
    });
    this.queues.set(projectId, next);
    void next.finally(() => { if (this.queues.get(projectId) === next) this.queues.delete(projectId); });
    return next;
  }

  private async handleRun(projectId: string, record: DeployRecord): Promise<void> {
    const loop = this.loops(projectId).find((l) => l.environmentId === record.environmentId);
    if (!loop) return;
    const decision = decideDeployFixLoop(loop, record);
    const name = record.environmentName;
    switch (decision.action) {
      case 'ignore':
        return;
      case 'succeeded':
        console.log(`[deploy-fix-loop] ${name} in ${projectId}: run ${record.id} succeeded after ${loop.failures} failed deploy(s) — done`);
        this.deps.noteToJob({ projectId, loop, note: `The deploy to ${name} succeeded${record.commitSha ? ` at ${record.commitSha.slice(0, 10)}` : ''}. Deploy until it works is done.` });
        this.remove(projectId, loop.environmentId);
        return;
      case 'stopped':
        this.stop(projectId, loop, `someone stopped the deploy (run ${record.id})`, record);
        return;
      case 'give_up':
        console.log(`[deploy-fix-loop] ${name} in ${projectId}: run ${record.id} failed — giving up after ${decision.failures} failed deploys`);
        this.deps.noteToJob({ projectId, loop, note: `The deploy to ${name} failed ${decision.failures} times, so Deploy until it works stopped. Nothing more will deploy by itself.` });
        this.stop(projectId, loop, `${decision.failures} deploys failed`, record, { failures: decision.failures });
        return;
      case 'redeploy': {
        console.log(`[deploy-fix-loop] ${name} in ${projectId}: run ${record.id} was cut off by a restart — deploying again`);
        // A verdict of its own (a failure spent), so the run-again row starts over.
        const change = { failures: decision.failures, runAgain: 0, lastRecordId: record.id };
        this.update(projectId, loop, change);
        await this.redeployOrStop(projectId, { ...loop, ...change });
        return;
      }
      case 'run_again': {
        console.log(`[deploy-fix-loop] ${name} in ${projectId}: run ${record.id} asked to be run again (exit ${DEPLOY_RUN_AGAIN_EXIT_CODE}, ${decision.runAgain} of ${DEPLOY_FIX_LOOP_MAX_RUN_AGAIN} in a row) — deploying again`);
        this.deps.noteToJob({ projectId, loop, note: `The deploy to ${name} asked to be run again (exit ${DEPLOY_RUN_AGAIN_EXIT_CODE}: nothing wrong with the code — ${decision.runAgain} of ${DEPLOY_FIX_LOOP_MAX_RUN_AGAIN} in a row). Deploying again.` });
        const change = { runAgain: decision.runAgain, lastRecordId: record.id };
        this.update(projectId, loop, change);
        await this.redeployOrStop(projectId, { ...loop, ...change });
        return;
      }
      case 'send_back':
        await this.sendBack(projectId, loop, record, decision.failures);
    }
  }

  private async sendBack(projectId: string, loop: DeployFixLoop, record: DeployRecord, failures: number): Promise<void> {
    if (!this.deps.mayAct(loop.armedBy)) {
      this.stop(projectId, loop, `${loop.armedBy.userName} can no longer manage this project's deploys`, record, { failures });
      return;
    }
    // Claim the run before the slow part. The next round's landing is its own.
    const claim = { failures, runAgain: 0, lastRecordId: record.id, lastFailureAt: record.finishedAt ?? this.now(), landedAt: null };
    this.update(projectId, loop, claim);
    const claimed = { ...loop, ...claim };
    const notSent = await this.deps.sendToJob({ projectId, loop: claimed, instruction: buildDeployFixLoopFollowup(record, failures) });
    if (notSent) {
      console.warn(`[deploy-fix-loop] ${record.environmentName} in ${projectId}: could not hand run ${record.id} to the job: ${notSent}`);
      this.stop(projectId, claimed, notSent, record);
      return;
    }
    console.log(`[deploy-fix-loop] ${record.environmentName} in ${projectId}: run ${record.id} failed — back to the job (failed deploy ${failures})`);
    // The run's panel then offers its ticket rather than another job.
    await this.deps.linkTicket({ projectId, recordId: record.id, kind: deployRunFailureBrief(record).kind, todoId: loop.todoId }).catch((err: unknown) => {
      console.warn(`[deploy-fix-loop] could not link task ${loop.todoId} to run ${record.id}:`, err);
    });
  }

  private async redeployOrStop(projectId: string, loop: DeployFixLoop): Promise<void> {
    try {
      await this.deps.redeploy({ projectId, environmentId: loop.environmentId, branch: loop.branch, at: loop.landedAt ?? this.now() });
    } catch (err) {
      const reason = `the deploy could not start: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[deploy-fix-loop] ${loop.environmentId} in ${projectId}: ${reason}`);
      this.stop(projectId, loop, reason);
    }
  }

  /** End it with a reason; `change` is what the deciding run moved besides. */
  private stop(projectId: string, loop: DeployFixLoop, stopReason: string, record?: DeployRecord, change: Partial<DeployFixLoop> = {}): void {
    this.update(projectId, loop, { ...change, stoppedAt: this.now(), stopReason, ...(record ? { lastRecordId: record.id } : {}) });
  }

  private loops(projectId: string): DeployFixLoop[] {
    return this.deps.projectService.get(projectId)?.deployFixLoops ?? [];
  }

  /**
   * Apply `change` to the loop as stored now. Only the fields named: a snapshot
   * taken before an await must not undo a pause made meanwhile.
   */
  private update(projectId: string, loop: DeployFixLoop, change: Partial<DeployFixLoop>): Project | null {
    return this.persist(projectId, this.loops(projectId).map((l) => (l.environmentId === loop.environmentId ? { ...l, ...change } : l)));
  }

  /** Store where the loops stand and tell every viewer (the Deploy tab shows them). */
  private persist(projectId: string, loops: DeployFixLoop[]): Project | null {
    this.deps.projectService.setDeployFixLoops(projectId, loops);
    const project = this.deps.projectService.get(projectId);
    if (project) this.deps.eventBus.emit('project:change', project, 'updated');
    return project;
  }
}
