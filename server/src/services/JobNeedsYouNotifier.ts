import type { Job } from '@runhq/server-protocol';

export interface JobNeedsYouDeps {
  projectName(projectId: string): string;
  isPrivate(jobId: string): boolean;
  send(notification: { userId: string; title: string; projectId: string; projectName: string; jobId: string }): Promise<void>;
}

/**
 * A job going into `needs_help` is waiting on a person, so they are told: its
 * owner, or whoever started it if nobody owns it. Once per wait: a summary update
 * while it still waits says nothing new. A job nobody owns or started (cron) has
 * nobody to tell.
 */
export class JobNeedsYouNotifier {
  /** Jobs whose current wait has been announced. */
  private readonly waiting = new Set<string>();

  constructor(private readonly deps: JobNeedsYouDeps) {}

  /** The caller tells the person itself, in its own words, about the wait that is starting. */
  alreadyTold(jobId: string): void {
    this.waiting.add(jobId);
  }

  onJobChange(job: Job): void {
    if (job.status !== 'needs_help') {
      this.waiting.delete(job.id);
      return;
    }
    if (this.waiting.has(job.id)) return;
    this.waiting.add(job.id);

    const userId = job.ownerUserId ?? job.startedByUserId;
    if (!userId) return;
    // A private job's name is what it was asked, so it never leaves.
    const name = this.deps.isPrivate(job.id) ? null : job.name?.trim();
    void this.deps
      .send({
        userId,
        title: (name || 'A job').slice(0, 300),
        projectId: job.projectId,
        projectName: this.deps.projectName(job.projectId),
        jobId: job.id,
      })
      .catch((err) => console.warn(`[JobNeedsYouNotifier] job ${job.id}: ${err instanceof Error ? err.message : String(err)}`));
  }
}
