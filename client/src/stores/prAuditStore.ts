/**
 * Re-export shim — the store moved to `@runhq/ui` (`src/git/prAuditStore.ts`)
 * alongside the branch-status cache it is refreshed with.
 */
export { usePrAuditStore, useProjectPrAudits } from '@runhq/ui';
export type { ProjectPrAudits } from '@runhq/ui';
