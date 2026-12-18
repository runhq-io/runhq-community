/** Re-export shim — moved to `@runhq/ui` (`src/git/baseBranchSyncStore.ts`); the app's job header reads the same standing base-sync failure. */
export { useBaseBranchSyncStore, standingAlertFor, standingAlertIn, pendingAlertFor, deferredSyncIn } from '@runhq/ui';
export type { BaseBranchSyncAlert, BaseSyncScope, ModalPlacement } from '@runhq/ui';
