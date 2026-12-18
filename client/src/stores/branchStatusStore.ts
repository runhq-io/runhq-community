/**
 * Re-export shim — the store moved to `@runhq/ui` (`src/git/branchStatusStore.ts`)
 * so the RunHQ app draws the same PR verdicts, waiting-to-merge count and job
 * header merge status from the same cache. Behaviour is unchanged.
 */
export { useBranchStatusStore, branchKey, pickHeaderPr, applyLandingRule } from '@runhq/ui';
export type { BranchStatusEntry } from '@runhq/ui';
