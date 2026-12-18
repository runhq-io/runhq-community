/**
 * What the Community stores need from the rest of the server, as narrow
 * interfaces the composition root satisfies (local accounts, the server's
 * settings, the project service). Kept here, not imported from those services,
 * so the stores stay testable on a bare database and free of the services'
 * own dependencies.
 */

/** This workspace, as a notification names it. */
export interface LocalServerIdentity {
  /** `config.serverId`: every task's `serverId`, every notification's `server_id`. */
  readonly serverId: string;
  /** The server's display name now (snapshotted onto each notification, as the cloud does). */
  serverName(): string;
}

/**
 * Who this server's people are. The cloud checks `server_members` (or the
 * owner) before a vote or a notification; Community asks its local accounts.
 */
export interface MemberDirectory {
  isMember(userId: string): boolean;
  /** Every member, the owner included (deploy results go to all of them). */
  memberIds(): string[];
}

/**
 * A project's current name, or null when unknown. The cloud prefers its
 * project mirror's name over the one a caller shipped and never shows a raw
 * project id; Community reads the project service the same way.
 */
export type ProjectNameResolver = (projectId: string) => string | null;
