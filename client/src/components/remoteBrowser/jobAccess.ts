import { createContext, useContext } from 'react';
import type { Job } from '@runhq/server-protocol';

/**
 * How the job on screen stands for the signed-in member. A job that uses a member's own
 * browser (Job.browserOf) is the team's to read — its chat, terminal, steps and screenshots — but only that member may
 * instruct it. For everyone else its panes are READ-ONLY: no composer, no typing into its terminal, no live screen, no
 * Done. Stopping it and ending its session stay with anyone who has those rights. The server enforces all of it (403
 * `job_private`); the panes follow it so nothing offers what would be refused.
 */
export interface JobAccess {
  readOnly: boolean;
  /**
   * Why it is read-only: another member's browser job (only they instruct it), or a job this viewer may read but not
   * instruct ("See everyone's jobs" without permission to instruct agents). Null when it is not.
   */
  reason: 'browser' | 'reader' | null;
  /** The member whose browser the job uses (their name), when it is read-only to this viewer for that reason. */
  memberName: string | null;
}

export const JobAccessContext = createContext<JobAccess>({ readOnly: false, reason: null, memberName: null });

export function useJobAccess(): JobAccess {
  return useContext(JobAccessContext);
}

// The access rule and the member lookup moved to `@runhq/ui` (`src/git/jobAccess.ts`) so the app gates the same way.
export { mayInstructJob, useBrowserJobMember } from '@runhq/ui';
export type { BrowserJobMember } from '@runhq/ui';
