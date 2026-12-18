/**
 * JobLifecycleService — close and delete jobs with full resource teardown.
 *
 * This is the one place the close/delete fan-out lives. The HTTP route
 * handlers shrink to: auth check → call here → emit events → return status.
 *
 * Closes use a state-machine (`startClose` → teardown → `finishClose`) so
 * concurrent close requests can't both run teardown.
 */

import type { Job } from '@runhq/server-protocol';
import type { JobService } from './JobService.js';
import type { ChannelService } from './ChannelService.js';
import type { ChannelTeardownService, ChannelTeardownReport, TeardownStepResult } from './ChannelTeardownService.js';
import type { JobActivityMonitor } from './JobActivityMonitor.js';
import type { PreviewManager } from './PreviewManager.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { CleanupActor, WorktreeCleanupResult } from './JobWorktreeCleanup.js';

export interface JobTeardownReport extends ChannelTeardownReport {
  jobId: string;
  jobSteps: TeardownStepResult[];
  totalFailures: number;
  /**
   * What the optional worktree cleanup decided, or null when it wasn't asked
   * for (the default) or couldn't run. A `deleted: false` result is the guard
   * working as intended, NOT a teardown failure — only a thrown error is.
   */
  worktree: WorktreeCleanupResult | null;
}

/**
 * `cleanupWorktree` opts into removing the job's worktree as part of teardown.
 * It is a REQUEST, not an instruction: {@link JobWorktreeCleanup} re-derives
 * safety from git and declines whenever anything could be lost.
 */
export interface JobTeardownOptions {
  cleanupWorktree?: boolean;
  /**
   * With `cleanupWorktree`: remove the worktree even when the only objection is
   * the job's own unmerged commits or uncommitted changes — the user chose to
   * discard them. Other objections still hold.
   */
  discardWork?: boolean;
  /** The user whose action this is, so their own preview watch isn't self-answered. */
  actor?: CleanupActor;
}

export type JobCloseResult =
  | { won: true; job: Job; report: JobTeardownReport }
  | { won: false };

export type JobDeleteResult =
  | { won: true; jobId: string; report: JobTeardownReport }
  | { won: false };

export interface JobLifecycleDeps {
  jobService: JobService;
  channelService: ChannelService;
  channelTeardown: ChannelTeardownService;
  jobActivityMonitor?: JobActivityMonitor;
  previewManager?: PreviewManager;
  terminalManager?: TerminalSessionManager;
  eventBus?: ServerEventBus;
  /**
   * Optional guarded worktree removal. Absent, or simply not asked for, the
   * worktree always survives the session — the long-standing default.
   */
  worktreeCleanup?: { removeIfSafe(job: Job, actor?: CleanupActor, opts?: { discardWork?: boolean }): Promise<WorktreeCleanupResult> };
  /**
   * The admission queue. A job ended while waiting there is withdrawn, so its
   * held start never runs.
   */
  admission?: { withdraw(jobId: string): boolean };
}

export class JobLifecycleService {
  /**
   * Jobs a delete is tearing down right now. Delete has no status transition
   * to claim (the row is erased at the end), so the claim is held here: a
   * second delete of the same job while the first runs must not run teardown —
   * or the worktree removal — a second time. In-process is the right scope:
   * teardown is process-scoped, and a crash mid-delete leaves the row, so the
   * job can simply be deleted again.
   */
  private readonly deleting = new Set<string>();

  constructor(private deps: JobLifecycleDeps) {}

  /**
   * Close a job. Returns:
   *   - null if the job doesn't exist.
   *   - { won: false } if another caller already won the close transition.
   *   - { won: true, job, report } if we successfully closed it.
   *
   * Caller decides HTTP status code:
   *   - won=false → 409 Conflict
   *   - won=true & report.totalFailures === 0 → 200 OK
   *   - won=true & report.totalFailures > 0 → 207 Multi-Status
   */
  async close(jobId: string, opts?: JobTeardownOptions): Promise<JobCloseResult | null> {
    const existing = this.deps.jobService.get(jobId);
    if (!existing) return null;

    // Atomic transition: idle/working/running/queued/needs_help/completed →
    // closing. `completed` is included because that is what a finished round
    // (ready for review) looks like, and ending it is the common case — its
    // coder still sits at its prompt. Null means another close is already
    // tearing it down (`closing`), or the job is in no state to end.
    const closing = this.deps.jobService.startClose(jobId, { fromCompleted: true });
    if (!closing) return { won: false };

    const report = await this.runJobTeardown(jobId, closing.channelId ?? null, opts);

    // Final transition: closing → completed. Always runs, even if teardown
    // had failures — leaving the job stuck in 'closing' is worse than
    // 'completed-with-warnings'.
    // This is End session — a person's "stop" — so it is recorded as such
    // (`endedAt`): `completed` alone reads to every automatic follow-up as an
    // agent finishing its round, and they would reopen the job straight away.
    const finished = this.deps.jobService.finishClose(jobId, undefined, { endedByPerson: true });
    const finalJob = finished ?? this.deps.jobService.get(jobId)!;

    this.deps.eventBus?.emit('job:change', finalJob, 'closed');
    if (report.totalFailures > 0) {
      this.deps.eventBus?.emit('job:teardown_failed' as any, finalJob, report);
    }

    console.log(`[teardown] job=${jobId} close complete failures=${report.totalFailures} durationMs=${report.durationMs}`);
    return { won: true, job: finalJob, report };
  }

  /**
   * Delete a job. Returns null if the job doesn't exist, `{ won: false }` if
   * another delete of it is already running. Always tears down resources and erases DB rows. The worktree goes too
   * only when `cleanupWorktree` asks and the guard agrees, exactly as on close.
   */
  async delete(jobId: string, opts?: JobTeardownOptions): Promise<JobDeleteResult | null> {
    // Claim before anything is awaited, so two requests can't both pass.
    if (this.deleting.has(jobId)) return { won: false };
    const existing = this.deps.jobService.get(jobId);
    if (!existing) return null;
    this.deleting.add(jobId);
    try {
      return await this.runDelete(jobId, existing, opts);
    } finally {
      this.deleting.delete(jobId);
    }
  }

  private async runDelete(jobId: string, existing: Job, opts?: JobTeardownOptions): Promise<JobDeleteResult> {
    const channelId = existing.channelId ?? null;
    // Teardown (including any worktree cleanup) runs while the job row is still
    // present: the cleanup reads `gitBranch`/`gitWorktreePath` off it.
    const report = await this.runJobTeardown(jobId, channelId, opts);

    // DB cleanup. Cascade-deletes conversations + messages.
    this.deps.jobService.delete(jobId);

    // Delete the backing channel's DB rows. The runtime resources were
    // already torn down above via channelTeardown.
    if (channelId) {
      try {
        this.deps.channelService.delete(channelId);
        this.deps.eventBus?.emit('channel:change', { id: channelId } as any, 'deleted');
      } catch (err) {
        console.warn(`[teardown] job=${jobId} channelService.delete failed:`, err);
      }
    }

    this.deps.eventBus?.emit('job:change', existing, 'deleted');

    console.log(`[teardown] job=${jobId} delete complete failures=${report.totalFailures} durationMs=${report.durationMs}`);
    return { won: true, jobId, report };
  }

  /**
   * Reclaim a job's live session resources without deleting its DB rows or
   * worktree. Used by the auto-close-deployed-jobs reaper to free the
   * agent/terminal/container session, preview port, browser session, and
   * activity-monitor entry that a shipped task's job is still holding.
   *
   * Unlike {@link close}, this runs teardown even when the job is already
   * `completed`: the `ready-for-review` completion path marks a job `completed`
   * WITHOUT teardown, so a deployed task's job can reach that state still
   * holding live resources. Teardown steps are all idempotent, so running them
   * on an already-clean job is a harmless no-op.
   *
   *   - Job in a closeable status (idle/working/running/needs_help) → win the
   *     `startClose` transition, tear down, `finishClose` → `completed`.
   *   - Job already `completed` (or otherwise not closeable) → tear down in
   *     place; status is left unchanged.
   *
   * Leaves the worktree alone unless `opts.cleanupWorktree` asks, as on close
   * (a deploy audit's job: its tree is a throwaway snapshot of what shipped).
   *
   * Returns null if the job doesn't exist.
   */
  async reclaimSession(jobId: string, opts?: Pick<JobTeardownOptions, 'cleanupWorktree' | 'discardWork'>): Promise<JobTeardownReport | null> {
    const existing = this.deps.jobService.get(jobId);
    if (!existing) return null;

    // Try to win the close transition. If we win, the job is transitioned
    // idle/working/... → closing and we must finishClose afterwards. If we
    // don't (already completed/closing), we still tear down to reclaim any
    // lingering resources, but leave the status as-is.
    const closing = this.deps.jobService.startClose(jobId);
    const channelId = (closing ?? existing).channelId ?? null;

    const report = await this.runJobTeardown(jobId, channelId, opts);

    if (closing) this.deps.jobService.finishClose(jobId);

    const finalJob = this.deps.jobService.get(jobId) ?? existing;
    this.deps.eventBus?.emit('job:change', finalJob, closing ? 'closed' : 'updated');
    if (report.totalFailures > 0) {
      this.deps.eventBus?.emit('job:teardown_failed' as any, finalJob, report);
    }

    console.log(`[teardown] job=${jobId} reclaim complete transitioned=${!!closing} failures=${report.totalFailures} durationMs=${report.durationMs}`);
    return report;
  }

  /**
   * Recover a job that's stuck in 'closing' (server crashed mid-teardown).
   * Resources from before the crash were process-scoped and died with the
   * server, so we just complete the state transition.
   */
  finishCloseFromCrash(jobId: string): Job | null {
    return this.deps.jobService.finishClose(jobId, 'Recovered from interrupted close');
  }

  private async runJobTeardown(
    jobId: string,
    channelId: string | null,
    opts?: JobTeardownOptions,
  ): Promise<JobTeardownReport> {
    const startedAt = Date.now();
    // First, and before anything is awaited: a queued job's held start must
    // not be released while the rest of teardown runs.
    this.deps.admission?.withdraw(jobId);
    const channelReport: ChannelTeardownReport = channelId
      ? await this.deps.channelTeardown.teardown(channelId, this.deps.channelService.get(channelId))
      : { channelId: '', steps: [], failures: 0, durationMs: 0 };

    const jobSteps: TeardownStepResult[] = [];

    // Release preview port. The port was allocated for this jobId.
    if (this.deps.previewManager) {
      await this.recordStep(jobSteps, 'preview.releasePort', () => {
        this.deps.previewManager!.releasePort(jobId);
      });
      // Clear DB row to match. Without this, the row's previewPort lingers
      // forever and a stale port→projectId resolution could leak a closed
      // job's projectId to the preview proxy.
      await this.recordStep(jobSteps, 'preview.clearDbRow', () => {
        this.deps.jobService.setPreview(jobId, null as any, null as any);
      });
    }

    // Drop monitor entry. Without this, the Map grows by one per closed job.
    if (this.deps.jobActivityMonitor) {
      await this.recordStep(jobSteps, 'monitor.untrack', () => {
        this.deps.jobActivityMonitor!.untrack(jobId);
      });
    }

    // Delete persisted scrollback files. Preserves prior behavior (close
    // and delete both deleted scrollback before this refactor).
    if (this.deps.terminalManager) {
      await this.recordStep(jobSteps, 'terminals.deleteScrollback', () => {
        this.deps.terminalManager!.deleteJobScrollback(jobId);
      });
    }

    // Remove the worktree LAST, and only when asked: everything above releases
    // in-process state, while this one deletes files off disk. Running it after
    // the reversible steps means a failure here can't strand them half-done.
    //
    // And only when the channel teardown fully succeeded. A terminal that
    // ignored its signal or an agent that failed to stop may still be writing
    // into the tree; removing it now would race that process. That is a veto,
    // not a failure — the guard isn't even consulted.
    let worktree: WorktreeCleanupResult | null = null;
    if (opts?.cleanupWorktree && this.deps.worktreeCleanup) {
      const job = this.deps.jobService.get(jobId);
      if (job && channelReport.failures > 0) {
        worktree = { deleted: false, reason: 'teardown_failed', branch: job.gitBranch ?? null };
      } else if (job) {
        await this.recordStep(jobSteps, 'worktree.cleanup', async () => {
          worktree = await this.deps.worktreeCleanup!.removeIfSafe(job, opts.actor, { discardWork: opts.discardWork === true });
        });
      }
    }

    const jobFailures = jobSteps.filter(s => !s.ok).length;
    return {
      ...channelReport,
      jobId,
      jobSteps,
      totalFailures: channelReport.failures + jobFailures,
      durationMs: Date.now() - startedAt,
      worktree,
    };
  }

  private async recordStep(
    out: TeardownStepResult[],
    name: string,
    fn: () => void | Promise<void>,
  ): Promise<void> {
    const t0 = Date.now();
    try {
      await fn();
      out.push({ name, ok: true, durationMs: Date.now() - t0 });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      out.push({ name, ok: false, durationMs: Date.now() - t0, error });
      console.warn(`[teardown] job-step name=${name} ok=false error="${error}"`);
    }
  }
}
