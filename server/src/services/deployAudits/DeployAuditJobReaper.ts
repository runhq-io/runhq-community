/**
 * DeployAuditJobReaper — clears away a deploy audit's job once its report is in.
 *
 * An audit job (DeployAuditJobs) is the Deploy tool's own: no task, so nothing
 * that retires task jobs (AutoCloseDeployedJobsService) ever reaches it. Left
 * alone, every audited deploy would keep a live coder session and a full
 * snapshot checkout of what shipped, forever. Its result lives on the deploy
 * record; the job itself is only worth keeping while someone may still be
 * talking to it.
 *
 * So, on each tick, a reported audit job that has been quiet for `quietMs`
 * (since its report, and since the job last changed — a person asking it about
 * a finding keeps it), whose coder is not mid-turn, and that nobody pinned or
 * kept, has its session ended, its snapshot removed (the guarded removal every
 * job's End session uses; the snapshot's changes are throwaway by design) and
 * the job archived with the reason that says so.
 */
import type { Job, JobArchiveReason } from '@runhq/server-protocol';
import { isJobKeptFromAutomaticArchive } from '@runhq/server-protocol';
import type { ReportedAuditJob } from '../DeployService.js';
import type { JobCoderMidTurn } from '../jobCoderTurn.js';

/** How long a reported audit job stays open after it last did anything. */
export const DEFAULT_AUDIT_JOB_QUIET_MS = 30 * 60 * 1000;
const DEFAULT_TICK_MS = 10 * 60 * 1000;

export interface DeployAuditJobReaperDeps {
  reportedAuditJobs(): ReportedAuditJob[];
  jobService: {
    get(jobId: string): Job | null | undefined;
    archive(jobId: string, reason: Extract<JobArchiveReason, { kind: 'deploy_audit_reported' }>, now?: number, causeAt?: number): boolean;
  };
  jobLifecycleService: {
    reclaimSession(jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }): Promise<unknown>;
  };
  coderMidTurn?: JobCoderMidTurn;
  eventBus: { emit(event: 'job:change', job: Job, action: 'updated'): void };
  now?: () => number;
  quietMs?: number;
  tickMs?: number;
}

export class DeployAuditJobReaper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly deps: DeployAuditJobReaperDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.deps.tickMs ?? DEFAULT_TICK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One sweep; returns the ids of the jobs it cleared away. Never throws. */
  async tick(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const reaped: string[] = [];
    try {
      for (const candidate of this.deps.reportedAuditJobs()) {
        try {
          if (await this.reap(candidate)) reaped.push(candidate.jobId);
        } catch (err) {
          console.warn(`[DeployAuditJobReaper] could not clear away audit job ${candidate.jobId}:`, err);
        }
      }
    } catch (err) {
      console.warn('[DeployAuditJobReaper] sweep failed:', err);
    } finally {
      this.running = false;
    }
    return reaped;
  }

  private async reap(candidate: ReportedAuditJob): Promise<boolean> {
    const now = (this.deps.now ?? Date.now)();
    const quietMs = this.deps.quietMs ?? DEFAULT_AUDIT_JOB_QUIET_MS;
    const job = this.deps.jobService.get(candidate.jobId);
    // Gone, already archived (by this, or by a person), or kept by a person.
    if (!job || job.archivedAt != null || isJobKeptFromAutomaticArchive(job)) return false;
    // Un-archived since its report: a person overruled this verdict.
    if (job.unarchivedAt != null && job.unarchivedAt >= candidate.reportedAt) return false;
    const lastActive = Math.max(candidate.reportedAt, job.updatedAt ?? 0);
    if (now - lastActive < quietMs) return false;
    // Asked last, right before the teardown: a turn running now is the next tick's to judge.
    const midTurn = this.deps.coderMidTurn?.(job.id) ?? null;
    if (midTurn) return false;

    await this.deps.jobLifecycleService.reclaimSession(job.id, { cleanupWorktree: true, discardWork: true });
    const archived = this.deps.jobService.archive(job.id, {
      kind: 'deploy_audit_reported',
      auditName: candidate.auditName,
      deployId: candidate.deployId,
      environmentName: candidate.environmentName,
    }, now, candidate.reportedAt);
    if (archived) {
      const updated = this.deps.jobService.get(job.id);
      if (updated) this.deps.eventBus.emit('job:change', updated, 'updated');
    }
    console.log(`[DeployAuditJobReaper] cleared away audit job ${job.id} (${candidate.auditName}, deploy ${candidate.deployId}), archived=${archived}`);
    return true;
  }
}
