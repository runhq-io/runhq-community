/**
 * Whether a person owns this workspace — asked about anyone, connected or not.
 *
 * A session's token says whether its holder is the owner (CloudAuth: `serverRole === 'owner'`), so a person with a
 * live session here is answered by it: it is the freshest word (ownership changing hands makes the old owner's
 * sessions re-mint, config.sessionNotBefore). A person with no session open — the owner who started a job and closed
 * the tab, while that job's coder edits a deploy environment (deployAccess) or an automation acts as them — is
 * answered by the cloud member directory (UserIdentityService), which carries each member's role. Before it, an
 * offline owner was nobody's owner and fell back to their roles, which an owner usually has none of.
 */
export interface LiveSession {
  userId: string | null;
  isOwner: boolean;
}

export function createWorkspaceOwnerCheck(deps: {
  /** The sessions connected right now. */
  liveSessions: () => Iterable<LiveSession>;
  /** The member directory's word, for someone with no session open. */
  directory: { isOwner(userId: string): boolean };
}): (userId: string) => boolean {
  return (userId) => {
    for (const session of deps.liveSessions()) {
      if (session.userId === userId) return session.isOwner;
    }
    return deps.directory.isOwner(userId);
  };
}
