import { useAuthStore } from '../stores/authStore';
import { useHasPermission, useIsAdmin } from '../stores/connectionStore';
import { useUserDirectoryFor } from '../stores/userDirectoryStore';
import type { Job } from '@runhq/server-protocol';

/** Whether `userId` may instruct `job`: only the member whose browser it uses, when it uses one; else anyone. */
export function mayInstructJob(job: Pick<Job, 'browserOf'> | null | undefined, userId: string | null): boolean {
  const member = job?.browserOf ?? null;
  return !member || member === userId;
}

/** A job's browser member, as the signed-in member sees them. */
export interface BrowserJobMember {
  /** The member whose browser the job uses; null for a job that uses none. */
  memberId: string | null;
  /** That member's name (null while unknown). */
  memberName: string | null;
  /** The signed-in member is that member. */
  isMe: boolean;
  /** The signed-in member may instruct the job (see {@link mayInstructJob}). */
  mayInstruct: boolean;
}

export function useBrowserJobMember(job: Pick<Job, 'browserOf' | 'serverId'> | null | undefined): BrowserJobMember {
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const directory = useUserDirectoryFor(job?.serverId ?? '');
  const memberId = job?.browserOf ?? null;
  return {
    memberId,
    memberName: memberId ? (directory.get(memberId)?.name ?? null) : null,
    isMe: !!memberId && memberId === me,
    mayInstruct: mayInstructJob(job, me),
  };
}

/**
 * Whether `userId` is one of the people `job` is the job OF — its owner or whoever started it. The server gives them
 * all of their job whatever their roles (RoleService.withJobGrants); this is the same rule, for what to offer.
 */
export function isJobPerson(job: Pick<Job, 'ownerUserId' | 'startedByUserId'> | null | undefined, userId: string | null): boolean {
  if (!job || !userId) return false;
  return job.ownerUserId === userId || job.startedByUserId === userId;
}

/**
 * Whether the signed-in member's roles, or the job being theirs, let them act on `job` itself — Resume, Unarchive,
 * rename, end its session: their own job, or `manage_jobs` (what the server's job routes ask: requireJobPermission).
 * Says nothing about a browser job's privacy: what instructs a job also needs {@link mayInstructJob}; ending its
 * session (the safe direction) does not.
 */
export function useMayManageJob(job: Pick<Job, 'ownerUserId' | 'startedByUserId'> | null | undefined): boolean {
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const admin = useIsAdmin();
  const manageJobs = useHasPermission('manage_jobs');
  // Without the job's row (not loaded yet), its people are unknown: the roles alone answer.
  return admin || manageJobs || isJobPerson(job, me);
}

/**
 * Whether the signed-in member's roles, or the job being theirs, let them INSTRUCT `job` — type into its terminal,
 * write to its coder: their own job, or `interact_agent` (the server's rule: RoleService.withJobGrants on the job's
 * channel). Someone who may only read the job ("See everyone's jobs") gets its panes read-only. Says nothing about a
 * browser job's privacy, which {@link mayInstructJob} decides on top.
 */
export function useMayInteractWithJob(job: Pick<Job, 'ownerUserId' | 'startedByUserId'> | null | undefined): boolean {
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const admin = useIsAdmin();
  const interact = useHasPermission('interact_agent');
  // Without the job's row (not loaded yet), its people are unknown: the roles alone answer.
  return admin || interact || isJobPerson(job, me);
}
