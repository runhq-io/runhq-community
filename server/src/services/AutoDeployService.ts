/**
 * AutoDeployService — deploy after merging.
 *
 * When work lands on the branch a project's chosen environment deploys, this
 * schedules a deploy of that environment `delayMs` later; every further
 * landing before it runs restarts the wait, so a burst of merges ships as ONE
 * deploy (the rules: `bundleLanding` in the protocol's autoDeploy.ts).
 *
 * ## What counts as "landed"
 *
 * A `base-branch:synced` whose outcome is `fast_forwarded`: the workspace's
 * own checkout of the base moved to include new work. Every road a merge takes
 * ends in that event — the Merge button and auto-merge (mergeExecutor), a PR
 * merged on github.com and a push straight to the base (baseBranchReconcile),
 * work that landed while the machine slept (the boot catch-up), and a refused
 * sync that later cleared (BaseSyncRecheck). It is also the right moment, not
 * merely a convenient one: a deploy runs against that checkout (DeployService
 * never checks anything out), so a merge the checkout could NOT take must not
 * schedule a deploy — it would ship the code from before the merge. Once the
 * checkout catches up, its own `fast_forwarded` schedules it. And because a
 * second report of the same merge (the merge's response, then GitHub's push
 * webhook) finds the checkout `already_current`, one merge is one landing.
 *
 * ## Where the timer lives
 *
 * Twice, on purpose. A workspace machine SUSPENDS when idle, so an in-process
 * timer alone sleeps through its deploy. The schedule is therefore also
 * mirrored to the cloud as a one-shot (`ScheduledDeployWake`), which wakes the
 * machine and calls back through `/api/internal/cron-fire`. While the machine
 * is awake the local timer fires on the dot; the cloud copy is the guarantee.
 * Either may fire — and both may — because {@link fire} claims the scheduled
 * deploy from the database before it starts anything, and a fire that finds
 * nothing due does nothing.
 *
 * The scheduled deploy itself is stored on the project, so a restart neither
 * loses it nor forgets how many merges it carries.
 *
 * ## A merged deploy fix redeploys at once
 *
 * When the landing is the fix job Fix failed deploys started (AutoFixTestsService)
 * for an environment whose deploy failed, THAT environment deploys again now: no
 * wait, whether or not Deploy after merging is on or points elsewhere, carrying
 * any merges already waiting for it (`ScheduledDeploy.testFix`). The loop
 * "deploy fails → fix → merge → deploy again" is the point of that feature, and a
 * fix sitting out a bundling delay — restarted by every unrelated merge — is a
 * broken deploy left broken. It goes through the same stored scheduled deploy,
 * so it waits for a run already in progress and survives a restart like any
 * other.
 */
import {
  autoDeployReadiness,
  deployEnvironmentBranch,
  bundleLanding,
  testFixRedeployReadiness,
  type AutomaticDeployInfo,
  type BaseBranchSyncedPayload,
  type DeployRecord,
  type Project,
  type ScheduledDeploy,
} from '@runhq/server-protocol';

/** How early a fire may arrive and still count as due (clock skew between the cloud and here). */
const DUE_TOLERANCE_MS = 5_000;

export interface AutoDeployProjectService {
  get(id: string): Project | null;
  list(serverId: string): Project[];
  setScheduledDeploy(id: string, scheduled: ScheduledDeploy | null): void;
}

/** The slice of DeployService this drives. */
export interface AutoDeployRunner {
  isRunning(projectId: string, environmentId: string): boolean;
  trigger(opts: {
    projectId: string;
    environmentId: string;
    userId: null;
    userName: null;
    automatic: AutomaticDeployInfo;
  }): Promise<DeployRecord>;
}

/**
 * The cloud copy of a project's scheduled deploy: a one-shot that wakes the
 * machine at `dueAt`, or none (`null`). Replaces whatever was there.
 */
export interface ScheduledDeployWake {
  set(projectId: string, dueAt: number | null): void;
}

export interface AutoDeployEventBus {
  on(event: 'base-branch:synced', listener: (payload: BaseBranchSyncedPayload) => void): unknown;
  on(event: 'deploy:update', listener: (payload: { projectId: string; record: DeployRecord }) => void): unknown;
  on(event: 'project:change', listener: (project: Project, action: 'created' | 'updated' | 'deleted') => void): unknown;
  emit(event: 'project:change', project: Project, action: 'updated'): unknown;
}

export interface AutoDeployDeps {
  serverId: string;
  projectService: AutoDeployProjectService;
  deployService: AutoDeployRunner;
  eventBus: AutoDeployEventBus;
  /** Absent without cloud credentials: the deploy then fires only while this machine is awake. */
  wake?: ScheduledDeployWake | null;
  /**
   * The environment a merged branch is the fix for — the environment whose
   * failed deploy Fix failed deploys started that branch's job for — or null
   * when it is no such fix (AutoFixTestsService.testFixEnvironmentFor).
   */
  testFixEnvironmentFor?: ((projectId: string, branch: string) => string | null) | null;
  now?: () => number;
}

/** Why a fire did not start a deploy — logged, and relayed to the cloud as a skip. */
export type AutoDeployFireResult =
  | { started: true; record: DeployRecord }
  | { started: false; reason: 'unknown_project' | 'nothing_scheduled' | 'not_due' | 'not_ready' | 'waiting_for_run' | 'busy' | 'failed' };

export class AutoDeployService {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Project → a merged test fix whose environment was mid-deploy while the
   * stored scheduled deploy belonged to another environment: it redeploys when
   * that run ends. (The ordinary case waits in the stored scheduled deploy.)
   */
  private readonly testFixAfterRun = new Map<string, { environmentId: string; branch: string; at: number }>();
  /** Projects with a fire in progress — a timer and the cloud arriving together start one deploy. */
  private readonly firing = new Set<string>();
  /**
   * Projects this service is writing right now. Its own writes emit
   * `project:change` (so viewers see the scheduled deploy), which this service
   * also listens to for OTHER people's edits; this keeps it from reacting to
   * itself mid-write.
   */
  private readonly writing = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: AutoDeployDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Subscribe, and pick up the deploys scheduled before this process started. Call once. */
  start(): void {
    this.deps.eventBus.on('base-branch:synced', (payload) => this.onBaseSynced(payload));
    this.deps.eventBus.on('deploy:update', (payload) => this.onDeployUpdate(payload));
    this.deps.eventBus.on('project:change', (project, action) => {
      if (this.writing.has(project.id)) return;
      if (action === 'deleted') this.forget(project.id);
      else if (action === 'updated') this.reconcile(project.id);
    });
    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      if (project.scheduledDeploy) this.reconcile(project.id);
    }
  }

  /** Stop every local timer (shutdown). The cloud copies stay: they are what wakes the next boot. */
  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  /** Work landed in a project's checkout — schedule (or bundle into) its deploy. */
  onBaseSynced(payload: BaseBranchSyncedPayload): void {
    if (payload.sync.outcome !== 'fast_forwarded') return;
    const project = this.deps.projectService.get(payload.projectId);
    if (!project) return;
    if (this.onTestFixLanded(project, payload)) return;
    const readiness = autoDeployReadiness(project);
    if (readiness.state !== 'ready') return;
    // The environment's own branch, not just the project's base: a landing on
    // a branch this environment does not deploy changes nothing it ships.
    if (deployEnvironmentBranch(readiness.environment, project) !== payload.sync.baseBranch) return;

    // A test fix already due for this environment keeps it due now: this
    // landing rides along rather than pushing it back by the wait.
    const prior = project.scheduledDeploy;
    const ridesTestFix = prior?.testFix === true && prior.environmentId === readiness.environment.id;
    const delayMs = ridesTestFix ? 0 : project.autoDeploy!.delayMs;
    const bundled = bundleLanding(prior, {
      environmentId: readiness.environment.id,
      at: this.now(),
      branch: payload.branch ?? null,
    }, delayMs);
    const next: ScheduledDeploy = ridesTestFix ? { ...bundled, testFix: true } : bundled;
    console.log(`[auto-deploy] ${payload.sync.baseBranch} moved in ${project.id}${payload.branch ? ` (${payload.branch})` : ''} — ${readiness.environment.name} deploys ${delayMs === 0 ? 'now' : `at ${new Date(next.dueAt).toISOString()}`} (${next.landings} landing(s) bundled)`);
    this.persist(project.id, next);
    this.arm(project.id, next);
  }

  /**
   * The landing is a merged test fix: schedule its environment's redeploy for
   * now. Returns whether it handled the landing (the merge-bundling rules then
   * do not apply to it).
   *
   * The project stores ONE scheduled deploy. When it already holds another
   * environment's (Deploy after merging points elsewhere), the fix's redeploy
   * cannot wait in it, so it starts directly — or, when that environment is
   * mid-deploy, when that run ends ({@link testFixAfterRun}); the landing then
   * also bundles for the other environment as usual.
   */
  private onTestFixLanded(project: Project, payload: BaseBranchSyncedPayload): boolean {
    const branch = payload.branch ?? null;
    if (!branch) return false;
    const environmentId = this.deps.testFixEnvironmentFor?.(project.id, branch) ?? null;
    if (!environmentId) return false;
    const readiness = testFixRedeployReadiness(project, environmentId, payload.sync.baseBranch);
    if (readiness.state !== 'ready') {
      console.log(`[auto-deploy] test fix ${branch} merged in ${project.id}, but it cannot redeploy the environment whose tests failed — ${readiness.state === 'branch_mismatch' ? `${readiness.environment.name} deploys ${deployEnvironmentBranch(readiness.environment, project)}, the fix merged into ${readiness.mergedInto}` : readiness.state}`);
      return false;
    }
    const now = this.now();
    const prior = project.scheduledDeploy;
    if (prior && prior.environmentId !== environmentId) {
      const pending = { environmentId, branch, at: now };
      if (this.deps.deployService.isRunning(project.id, environmentId)) {
        console.log(`[auto-deploy] test fix ${branch} merged in ${project.id} — ${readiness.environment.name} is mid-deploy; it redeploys when that run ends`);
        this.testFixAfterRun.set(project.id, pending);
      } else {
        this.startTestFixRedeploy(project.id, pending);
      }
      return false;
    }
    const next: ScheduledDeploy = { ...bundleLanding(prior, { environmentId, at: now, branch }, 0), testFix: true };
    console.log(`[auto-deploy] test fix ${branch} merged in ${project.id} — redeploying ${readiness.environment.name} now (${next.landings} landing(s) bundled)`);
    this.persist(project.id, next);
    this.arm(project.id, next);
    return true;
  }

  /** Start a test fix's redeploy outside the stored scheduled deploy (see {@link onTestFixLanded}). */
  private startTestFixRedeploy(projectId: string, pending: { environmentId: string; branch: string; at: number }): void {
    console.log(`[auto-deploy] test fix ${pending.branch} merged in ${projectId} — redeploying its environment now`);
    void this.deps.deployService.trigger({
      projectId,
      environmentId: pending.environmentId,
      userId: null,
      userName: null,
      automatic: { landings: 1, branches: [pending.branch], firstLandedAt: pending.at, testFix: true },
    }).catch((err) => console.warn(`[auto-deploy] could not redeploy ${pending.environmentId} in ${projectId} after its test fix: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** Whether a scheduled deploy can still run: a test fix's own rules, else Deploy after merging's. */
  private scheduledReadiness(project: Project, scheduled: ScheduledDeploy): { ok: true; environment: { id: string; name: string } } | { ok: false; why: string } {
    if (scheduled.testFix) {
      const r = testFixRedeployReadiness(project, scheduled.environmentId, null);
      return r.state === 'ready' ? { ok: true, environment: r.environment } : { ok: false, why: r.state };
    }
    const r = autoDeployReadiness(project);
    if (r.state !== 'ready') return { ok: false, why: r.state };
    if (r.environment.id !== scheduled.environmentId) return { ok: false, why: 'another environment is chosen now' };
    return { ok: true, environment: r.environment };
  }

  /**
   * A deploy run changed. Two things follow from it:
   *  - a run a PERSON started, after the scheduled deploy's last landing, to
   *    the same environment ships everything that scheduled deploy was going
   *    to — so it is dropped rather than repeated;
   *  - a run ending releases a scheduled deploy that came due while it ran.
   */
  onDeployUpdate({ projectId, record }: { projectId: string; record: DeployRecord }): void {
    const afterRun = this.testFixAfterRun.get(projectId);
    if (afterRun && afterRun.environmentId === record.environmentId) {
      // A person's deploy started after the fix landed carries it; a run that
      // ended releases it.
      if (record.outcome === 'running' && !record.automatic && record.startedAt >= afterRun.at) this.testFixAfterRun.delete(projectId);
      else if (record.outcome !== 'running') {
        this.testFixAfterRun.delete(projectId);
        this.startTestFixRedeploy(projectId, afterRun);
      }
    }
    const scheduled = this.deps.projectService.get(projectId)?.scheduledDeploy;
    if (!scheduled || record.environmentId !== scheduled.environmentId) return;
    if (record.outcome === 'running') {
      if (!record.automatic && record.startedAt >= scheduled.lastLandedAt) {
        console.log(`[auto-deploy] ${record.triggeredByUserName ?? 'someone'} deployed ${record.environmentName} in ${projectId} by hand — it carries the ${scheduled.landings} bundled landing(s); dropping the scheduled deploy`);
        this.clear(projectId);
      }
      return;
    }
    if (scheduled.waitingForRun) void this.fire(projectId);
  }

  /**
   * Bring a project's scheduled deploy in line with its settings and arm its
   * timers. Idempotent, and writes only when something changed — it runs on
   * every `project:change`, including the ones its own writes emit.
   *
   *  - Not ready any more (switched off, environment removed, branch moved),
   *    or pointed at another environment: the scheduled deploy is dropped.
   *  - The wait changed: it counts from the last landing with the new wait.
   */
  reconcile(projectId: string): void {
    const project = this.deps.projectService.get(projectId);
    const scheduled = project?.scheduledDeploy;
    if (!project || !scheduled) {
      this.disarm(projectId);
      return;
    }
    const readiness = this.scheduledReadiness(project, scheduled);
    if (!readiness.ok) {
      console.log(`[auto-deploy] dropping ${projectId}'s scheduled deploy — ${readiness.why}`);
      this.clear(projectId);
      return;
    }
    // A test fix is due at once whatever the wait is set to.
    const dueAt = scheduled.testFix ? scheduled.dueAt : scheduled.lastLandedAt + project.autoDeploy!.delayMs;
    if (dueAt !== scheduled.dueAt && !scheduled.waitingForRun) {
      const next = { ...scheduled, dueAt };
      this.persist(projectId, next);
      this.arm(projectId, next);
      return;
    }
    if (scheduled.waitingForRun && !this.deps.deployService.isRunning(projectId, scheduled.environmentId)) {
      // A restart reaped the run it was waiting for: nothing will end it now.
      void this.fire(projectId);
      return;
    }
    if (!scheduled.waitingForRun && !this.timers.has(projectId)) this.arm(projectId, scheduled);
  }

  /** Drop a project's scheduled deploy (the Deploy tab's Cancel). Returns whether there was one. */
  cancel(projectId: string): boolean {
    if (!this.deps.projectService.get(projectId)?.scheduledDeploy) return false;
    console.log(`[auto-deploy] scheduled deploy of ${projectId} cancelled`);
    this.clear(projectId);
    return true;
  }

  /**
   * Run the project's scheduled deploy if it is due. Called by the local
   * timer, the cloud's wake (`cron-fire`), and a run ending. Safe to call
   * any number of times: the scheduled deploy is claimed from the database
   * before the run starts, so only the first due call deploys.
   */
  async fire(projectId: string): Promise<AutoDeployFireResult> {
    if (this.firing.has(projectId)) return { started: false, reason: 'busy' };
    this.firing.add(projectId);
    try {
      const project = this.deps.projectService.get(projectId);
      if (!project) return { started: false, reason: 'unknown_project' };
      const scheduled = project.scheduledDeploy;
      if (!scheduled) return { started: false, reason: 'nothing_scheduled' };

      if (!scheduled.waitingForRun && scheduled.dueAt > this.now() + DUE_TOLERANCE_MS) {
        // Early — the cloud copy is from before a later landing restarted the
        // wait (its replacement may still be in flight). Re-arm and wait.
        this.arm(projectId, scheduled);
        return { started: false, reason: 'not_due' };
      }

      const readiness = this.scheduledReadiness(project, scheduled);
      if (!readiness.ok) {
        this.clear(projectId);
        return { started: false, reason: 'not_ready' };
      }

      if (this.deps.deployService.isRunning(projectId, scheduled.environmentId)) {
        // That run started before these landings, so it does not carry them.
        // Wait for it; its end (onDeployUpdate) fires this again.
        if (!scheduled.waitingForRun) {
          console.log(`[auto-deploy] ${readiness.environment.name} in ${projectId} is mid-deploy — the scheduled deploy runs when it ends`);
          this.disarm(projectId);
          this.persist(projectId, { ...scheduled, waitingForRun: true });
        }
        return { started: false, reason: 'waiting_for_run' };
      }

      // Claim it, then start. The check above and the trigger's own
      // per-environment lock run with no await between them.
      this.clear(projectId);
      try {
        const record = await this.deps.deployService.trigger({
          projectId,
          environmentId: scheduled.environmentId,
          userId: null,
          userName: null,
          automatic: {
            landings: scheduled.landings,
            branches: scheduled.branches,
            firstLandedAt: scheduled.firstLandedAt,
            ...(scheduled.testFix ? { testFix: true } : {}),
          },
        });
        console.log(`[auto-deploy] deploying ${readiness.environment.name} in ${projectId} — ${scheduled.landings} landing(s) bundled (run ${record.id})`);
        return { started: true, record };
      } catch (err) {
        // A configuration problem (no folder, folder gone): retrying on a timer
        // cannot fix it, and the next landing schedules a fresh attempt.
        console.warn(`[auto-deploy] could not start ${readiness.environment.name} in ${projectId}: ${err instanceof Error ? err.message : String(err)}`);
        return { started: false, reason: 'failed' };
      }
    } finally {
      this.firing.delete(projectId);
    }
  }

  /** Arm both copies of the timer for a scheduled deploy (or fire it, when it is already due). */
  private arm(projectId: string, scheduled: ScheduledDeploy): void {
    this.disarmLocal(projectId);
    const wait = scheduled.dueAt - this.now();
    if (wait <= 0) {
      this.deps.wake?.set(projectId, null);
      void this.fire(projectId);
      return;
    }
    this.timers.set(projectId, setTimeout(() => {
      this.timers.delete(projectId);
      void this.fire(projectId);
    }, wait));
    this.deps.wake?.set(projectId, scheduled.dueAt);
  }

  private disarmLocal(projectId: string): void {
    const timer = this.timers.get(projectId);
    if (timer) clearTimeout(timer);
    this.timers.delete(projectId);
  }

  private disarm(projectId: string): void {
    this.disarmLocal(projectId);
    this.deps.wake?.set(projectId, null);
  }

  /** No scheduled deploy any more: stored, timers, and the cloud copy. */
  private clear(projectId: string): void {
    this.disarm(projectId);
    this.persist(projectId, null);
  }

  /** A deleted project: its timers go; there is no row left to write. */
  private forget(projectId: string): void {
    this.disarm(projectId);
    this.testFixAfterRun.delete(projectId);
  }

  /** Store the scheduled deploy and tell every viewer (the Deploy tab shows it). */
  private persist(projectId: string, scheduled: ScheduledDeploy | null): void {
    this.writing.add(projectId);
    try {
      this.deps.projectService.setScheduledDeploy(projectId, scheduled);
      const project = this.deps.projectService.get(projectId);
      if (project) this.deps.eventBus.emit('project:change', project, 'updated');
    } finally {
      this.writing.delete(projectId);
    }
  }
}
