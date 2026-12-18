/**
 * Re-export shim — the store moved to `@runhq/ui` (`src/git/prMergeStore.ts`)
 * when the mobile app grew a Git tab. Merge-in-flight state is published per
 * PULL REQUEST, not per surface, so a merge started on a phone must lock the
 * button on the desktop (and vice versa) — which only works if both clients
 * read the same store. See `../api/githubApi`.
 */
export {
  prMergeKey,
  usePrMergeStore,
  usePrMerge,
  runPrMerge,
  useMergeBusyLabel,
} from '@runhq/ui';
export type { PrMergeRef, PrMergeState, PrMergeView, PrMergeOutcome } from '@runhq/ui';
