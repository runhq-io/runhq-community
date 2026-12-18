import { AUTO_CLOSE_MIN_THRESHOLD_MS, isDeployedStatus, deployedEnvId, isJobKeptFromAutomaticArchive } from '@runhq/server-protocol';
import type { JobService } from './JobService.js';
import type { JobLifecycleService } from './JobLifecycleService.js';
import type { ProjectService } from './TankService.js';
import type { TaskStore } from '../edition/contracts.js';
import type { JobCoderMidTurn } from './jobCoderTurn.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

const DEFAULT_TICK_MS = 10 * 60 * 1000; // 10 minutes
const PER_PROJECT_LIMIT = 50;

interface AutoCloseDeployedJobsServiceDeps {
  jobService: JobService;
  jobLifecycleService: JobLifecycleService;
  projectService: ProjectService;
  canonicalTaskApi: TaskStore;
  /**
   * Where the archive is announced. Clients learn of a job change only through
   * `job:change`; the session teardown announces the close, and without this
   * the archive written after it reached no one, so every tab that had the job
   * open kept showing it unarchived (no archived notice, no Unarchive).
   */
  eventBus: Pick<ServerEventBus, 'emit'>;
  /**
   * Why a job's coder is mid-turn right now, or null. Asked before the
   * session teardown, which would otherwise kill the turn outright. Absent in
   * headless wirings, where there is no coder to ask.
   */
  coderMidTurn?: JobCoderMidTurn;
  /** Constrains scans to a single workspace server. */
  serverId?: string;
  /** Override the wall clock for tests. */
  now?: () => number;
  /** Override the periodic tick interval (ms). */
  tickMs?: number;
}

/**
 * Periodically closes the *live session* of jobs whose parent task has been in a
 * `deployed` status for longer than the threshold configured on their project,
 * then archives the (now shipped-and-idle) job row.
 *
 * "Close the session" means {@link JobLifecycleService.reclaimSession}: the
 * agent/terminal/container session, preview port, browser session, and activity-
 * monitor entry are torn down. It is NON-destructive — the on-disk worktree and
 * the archived job row are preserved and stay reachable from the parent todo.
 *
 * Why this exists: a shipped ("deployed") task's job frequently still holds live
 * resources even after it reaches `completed` (the ready-for-review completion
 * path marks a job `completed` without teardown). Those resources leak until the
 * job is explicitly closed. This reaper reclaims them once the work has been
 * deployed long enough that no one is going to re-engage the session.
 *
 * The service depends only on service-level interfaces (no `Database` handle, no
 * raw SQL) so the orchestration stays storage-agnostic.
 *
 * Gating model:
 *  - `deployed_at` (set by the deploy pipeline) is the authoritative age anchor,
 *    falling back to the job's `closed_at` for tasks deployed before that column
 *    existed. Candidate SQL pre-filters on this anchor.
 *  - Before acting, the task's *current* status is confirmed to be a deployed
 *    status via BE (`getTask`). This is what makes a task reopened out of
 *    `deployed` safe — its stale anchor never triggers a close.
 *  - A pinned job (`jobs.pinned_at`) is never a candidate, and is re-checked
 *    immediately before teardown so a pin placed mid-batch still holds.
 *  - A job whose coder is mid-turn is left for a later tick. Its status can
 *    read `completed` while the coder works (`ready-for-review` is called from
 *    inside a turn), and the status is all selection and `archive()` see.
 */
export class AutoCloseDeployedJobsService {
  private intervalId: NodeJS.Timeout | null = null;
  private readonly tickMs: number;
  private readonly now: () => number;
  private running = false;

  constructor(private readonly deps: AutoCloseDeployedJobsServiceDeps) {
    this.tickMs = deps.tickMs ?? DEFAULT_TICK_MS;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Schedule the periodic tick AND fire one immediately. The immediate tick
   * matters because workspaces run on Fly machines that auto-suspend; without
   * it, a freshly-woken machine would not act on eligible jobs until a full
   * interval after it wakes, contradicting the user's mental model of the rule.
   */
  start(): void {
    if (this.intervalId) return;
    this.intervalId = setInterval(() => {
      this.tick().catch(err => console.error('[AutoCloseDeployedJobs] tick error:', err));
    }, this.tickMs);
    // Run immediately. Errors are logged inside tick(); we do not await to
    // avoid blocking the caller on slow BE round-trips during startup.
    this.tick().catch(err => console.error('[AutoCloseDeployedJobs] startup tick error:', err));
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  /**
   * Single pass over all enabled projects. Returns counts; safe to call
   * directly from tests or an admin "run now" hook.
   */
  async tick(): Promise<{ closed: number }> {
    if (this.running) {
      // Don't pile ticks on top of each other if a previous tick is slow.
      return { closed: 0 };
    }
    this.running = true;
    try {
      return await this.runOnce();
    } finally {
      this.running = false;
    }
  }

  async runOnce(): Promise<{ closed: number }> {
    const projects = this.deps.projectService.list(this.deps.serverId ?? '');
    let closed = 0;

    for (const project of projects) {
      const rule = project.autoCloseDeployedJobs ?? null;
      if (!rule || !rule.enabled) continue;

      const thresholdMs = Math.max(rule.deployedThresholdMs, AUTO_CLOSE_MIN_THRESHOLD_MS);
      const deployedBefore = this.now() - thresholdMs;

      // Optional environment scope. Empty/absent → apply to every deployed env
      // (the original behavior). A non-empty set restricts closes to tasks whose
      // current status is `deployed:<id>` for one of these ids.
      const envScope = rule.environmentIds && rule.environmentIds.length > 0
        ? new Set(rule.environmentIds)
        : null;

      const candidates = this.deps.jobService.findDeployedCloseCandidates({
        projectId: project.id,
        deployedBefore,
        limit: PER_PROJECT_LIMIT,
      });

      for (const candidate of candidates) {
        if (await this.processCandidate(project.id, candidate, envScope, {
          thresholdMs,
          // The project is already in hand here; passing its environments down
          // keeps the per-candidate path free of any further lookup, so a name
          // for the archive reason can never be the thing that stops a close.
          environments: project.deployConfig?.environments ?? [],
        })) closed++;
      }
    }

    return { closed };
  }

  /**
   * Process one candidate. Returns whether the job's session was closed +
   * archived. Per-candidate errors are caught so one failure doesn't stop the
   * outer loop.
   */
  private async processCandidate(
    projectId: string,
    candidate: { jobId: string; canonicalTaskId: string; deployedAt: number | null; closedAt: number | null },
    envScope: Set<string> | null,
    rule: { thresholdMs: number; environments: Array<{ id: string; name: string }> },
  ): Promise<boolean> {
    try {
      // Authoritative gate: confirm the task is CURRENTLY deployed. A stale
      // anchor on a task that was reopened out of `deployed` must never fire.
      const task = await this.deps.canonicalTaskApi.getTask(candidate.canonicalTaskId);
      if (!task || !isDeployedStatus(task.status)) return false;

      // Environment scope: when the rule targets specific environments, only
      // close tasks whose deployed env is in the set. The legacy bare `deployed`
      // status (no env id) is excluded from any scoped rule — it can't be
      // attributed to one of the selected environments.
      if (envScope) {
        const envId = deployedEnvId(task.status);
        if (!envId || !envScope.has(envId)) return false;
      }

      // A pinned job (or one a person un-archived) is the user opting out of
      // automatic removal. Selection already excludes those rows, but a batch is processed one BE round-
      // trip at a time, so re-read right before the (irreversible) session
      // teardown: a pin placed mid-batch must still win.
      const job = this.deps.jobService.get(candidate.jobId);
      if (!job || isJobKeptFromAutomaticArchive(job)) return false;

      // The same re-read guards the other override: a job un-archived at or
      // after the deployment this rule is judging (selection's anchor) has had
      // this exact verdict overruled by a person, and an Unarchive clicked
      // mid-batch must not lose its session to a select that predates it.
      const anchor = candidate.deployedAt ?? candidate.closedAt;
      if (anchor == null) return false;
      if (job.unarchivedAt != null && job.unarchivedAt >= anchor) return false;

      // The coder's own account of whether it is working, asked last so it is
      // as fresh as possible when the teardown follows. A job at rest by its
      // status can still have a turn running; the next tick re-judges it.
      const midTurn = this.deps.coderMidTurn?.(candidate.jobId) ?? null;
      if (midTurn) {
        console.log(`[AutoCloseDeployedJobs] Not closing job ${candidate.jobId} yet: ${midTurn}`);
        return false;
      }

      // Terminate the live session (idempotent teardown; also closes an idle
      // job). Non-destructive to the worktree and DB rows.
      await this.deps.jobLifecycleService.reclaimSession(candidate.jobId);

      // Archive the now shipped-and-idle job row so it drops out of the active
      // list. archive() is idempotent and race-safe. The reason names the rule
      // that fired, its threshold and the environment the task shipped to, so
      // the job can answer "why did this disappear?" without anyone having to
      // line its timestamp up against the deploy history. The anchor goes in
      // as the cause, so the write itself refuses a job un-archived since the
      // deployment it is about — the race-proof half of the re-read above.
      const envId = deployedEnvId(task.status);
      const didArchive = this.deps.jobService.archive(candidate.jobId, {
        kind: 'deployed_threshold',
        canonicalTaskId: candidate.canonicalTaskId,
        taskStatus: task.status,
        environmentId: envId ?? null,
        environmentName: rule.environments.find((e) => e.id === envId)?.name ?? null,
        thresholdMs: rule.thresholdMs,
      }, this.now(), anchor);
      if (didArchive) {
        const archived = this.deps.jobService.get(candidate.jobId);
        if (archived) this.deps.eventBus.emit('job:change', archived, 'updated');
      }

      console.log(
        `[AutoCloseDeployedJobs] Closed session for job ${candidate.jobId} ` +
        `(project ${projectId}, task ${candidate.canonicalTaskId}, status ${task.status}, archived=${didArchive})`,
      );
      return true;
    } catch (err) {
      console.warn(
        `[AutoCloseDeployedJobs] Skipping candidate ${candidate.jobId} ` +
        `(project ${projectId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }
}
