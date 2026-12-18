/**
 * What of a browser job may leave this machine for the cloud API.
 *
 * The team reads a browser job in RunHQ, on this workspace. The BE is another trust domain: it serves what a workspace
 * sends it to every member of the server (a task's activity and comments, its notifications, its audits) and to widget
 * customers (a live session), and knows nothing of browser jobs. So a browser job's own words (pages it read in the
 * member's signed-in browser may be in them) do not leave this machine: what the job writes (its milestones and `say`
 * text, its comments, its status notes, an audit's summary, a message to a live session) goes out as a neutral marker
 * pointing to RunHQ, or not at all, and no live session ever reaches it. Its status and that it exists stay visible.
 *
 * One gate for the whole process, set at boot from JobPrivacy: every path to the BE (CanonicalTaskApiClient, which
 * several services construct for themselves, and the live-session bridge) asks it, so none can forget it. Unset (a test,
 * a CLI) means no job is private: nothing could have made one.
 */

/** What a browser job's own words become on their way to the BE. */
export const PRIVATE_JOB_PROGRESS = 'A job using its member’s browser made progress. Its team can read what it did in RunHQ.';

export interface BeOutboundPrivacy {
  /** The private job behind any id of its content (its id, its channel / agent id, a terminal session), or null. */
  privateJobOf(id: string | null | undefined): string | null;
  /** The member a job belongs to, or null when it is the team's. */
  holderOfJob(jobId: string | null | undefined): string | null;
}

let gate: BeOutboundPrivacy | null = null;

/** Set once at boot (server.ts), from JobPrivacy. */
export function setBeOutboundPrivacy(privacy: BeOutboundPrivacy | null): void {
  gate = privacy;
}

/** The private job any of `ids` names, or null when none does. */
export function privateJobAmong(...ids: Array<unknown>): string | null {
  if (!gate) return null;
  for (const id of ids) {
    if (typeof id !== 'string' || !id) continue;
    const job = gate.privateJobOf(id);
    if (job) return job;
  }
  return null;
}

/** The member a private job belongs to. */
export function holderOfPrivateJob(jobId: string): string | null {
  return gate?.holderOfJob(jobId) ?? null;
}
