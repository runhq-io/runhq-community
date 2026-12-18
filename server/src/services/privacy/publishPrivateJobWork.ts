/**
 * Publishing a private job's work: the rule, wherever its tree is published from.
 *
 * Only a private job's work is published this way (a job that is not private
 * pushes its branch as every job does), and only by the job itself (`asJob`:
 * its own token on its own route) or by the member it belongs to.
 */
import type { JobPrivacy } from './JobPrivacy.js';

/** Why a publish was refused: 403 not theirs, 409 nothing here can publish it. */
export class PublishRefusedError extends Error {
  constructor(message: string, readonly status: 403 | 409) {
    super(message);
    this.name = 'PublishRefusedError';
  }
}

export interface PublishPrivateJobWorkDeps {
  privacy: Pick<JobPrivacy, 'holderOfJob' | 'canAct'>;
  /** Hands the job's own tree's branch back into the project's shared repository; null when it has no tree of its own. */
  publishPrivateBranch?: (job: { id: string; projectId: string | null }) => Promise<{ branch: string } | null>;
}

/** The job's published branch; null for a job that is not private. */
export async function publishPrivateJobWork(
  deps: PublishPrivateJobWorkDeps,
  job: { id: string; projectId?: string | null },
  actingUserId: string | null | undefined,
  asJob: boolean,
): Promise<{ branch: string } | null> {
  if (deps.privacy.holderOfJob(job.id) === null) return null;
  if (!asJob && !deps.privacy.canAct(actingUserId ?? null, job.id, 'act')) throw new PublishRefusedError('Only the member this job belongs to can publish its work.', 403);
  if (!deps.publishPrivateBranch) throw new PublishRefusedError('This workspace cannot publish a private job’s work.', 409);
  return deps.publishPrivateBranch({ id: job.id, projectId: job.projectId ?? null });
}
