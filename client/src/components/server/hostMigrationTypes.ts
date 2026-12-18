/** The host-migration fields of a server row, and what they mean for a screen (hostMigrationState.ts). */

/** The `hostMigration` block of `GET /api/servers/:serverId`. */
export interface HostMigrationApiState {
  inProgress?: boolean;
  startedAt?: string | null;
  failedAt?: string | null;
  error?: string | null;
}

/** The fields of that response this module reads. Everything is optional: an
 *  older API that has never heard of host migrations must degrade to the plain
 *  capacity-blocked offer, never to a phantom migration. */
export interface CapacityServerFields {
  capacityBlocked?: boolean;
  capacityBlockReason?: string | null;
  hostMigration?: HostMigrationApiState | null;
}

export interface MigrationFailure {
  at: string;
  error: string | null;
}

export type HostMigrationView =
  /** A migration is under way. Show progress; do not offer to start one. */
  | { kind: 'migrating' }
  /** Blocked and nothing running. `lastFailure` is non-null iff an attempt failed. */
  | { kind: 'blocked'; reason: string | null; lastFailure: MigrationFailure | null }
  /** Not capacity-blocked — this screen has nothing to say. */
  | { kind: 'none' };
