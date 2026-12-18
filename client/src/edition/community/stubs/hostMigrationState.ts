/**
 * Community edition stand-in for `@/components/server/hostMigrationState` (client/build-config/edition.ts).
 * Capacity blocks and host migrations are RunHQ cloud's machines: a Community
 * server is never capacity-blocked, so there is nothing for a screen to say.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { CapacityServerFields, HostMigrationView } from '@/components/server/hostMigrationTypes';

export type { CapacityServerFields, HostMigrationApiState, HostMigrationView, MigrationFailure } from '@/components/server/hostMigrationTypes';

export function readHostMigrationState(_server: CapacityServerFields | null | undefined): HostMigrationView {
  return { kind: 'none' };
}
