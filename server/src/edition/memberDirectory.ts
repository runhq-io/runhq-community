/**
 * Who the workspace's members are, as the edition's account system says: the cloud's server-member directory
 * (ee/services/UserIdentityService.ts), Community's local accounts. The server reads it synchronously (a warm cache)
 * to stamp coders' commits with their human author, attribute commits back to members, name members in records, know
 * an owner who has no session open, and let go of what a departed member left behind.
 */

/** The commit identity a member's coders work under. */
export interface GitIdentity {
  name: string;
  email: string;
}

/** The member a commit author email belongs to — the reverse of {@link GitIdentity}. */
export interface CommitAuthorMember {
  userId: string;
  /** How the member is named in reports: username first, the way the activity feed names them. */
  displayName: string;
}

export interface MemberDirectory {
  /** A member's commit identity; null if unknown or not yet loaded. Never blocks. */
  lookup(userId: string | null | undefined): GitIdentity | null;
  /** The member whose commit identity is `email` (case-insensitive); null for an author outside the directory. */
  memberForEmail(email: string | null | undefined): CommitAuthorMember | null;
  /** Whether the directory says `userId` owns the workspace. False until it has loaded. */
  isOwner(userId: string | null | undefined): boolean;
  /**
   * The members as the directory last said; null until it has loaded once. A directory that loaded empty says nobody
   * is a member (everyone left); one that never loaded says nothing about membership.
   */
  members(): ReadonlySet<string> | null;
  /** Called after every load (never after a failed one) with the members. Returns the unsubscribe. */
  onRefreshed(fn: (members: ReadonlySet<string>) => void): () => void;
  /** Start a background reload unless one is running. */
  ensureFresh(): void;
  /** Reload the directory. Never throws: a failed reload keeps the previous one. */
  refresh(): Promise<void>;
}
