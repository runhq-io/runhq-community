/**
 * The web app's tool counts: the shared counting in `@runhq/ui`, joined to the
 * branch verdicts only this app holds.
 *
 * Every surface that shows the Jobs numbers imports them from HERE rather than
 * from `@runhq/ui` directly, for the reason the counting module states about
 * its stores: the pill's number and the list that has to show you the same jobs
 * must be one answer. A surface that reached past this file would count on the
 * ticket alone and put closed-PR and already-landed jobs back into its pill
 * while the Jobs strip beside it left them out.
 *
 * The shared hooks REQUIRE the settled set, so reaching past this file is a
 * type error rather than a silent disagreement.
 */
// The join itself lives in `@runhq/ui` (`src/git/mergeToolCounts.ts`) so the
// RunHQ app counts through the same one; this module keeps the plain names.
export {
  useMergeAwareProjectToolCounts as useProjectToolCounts,
  useMergeAwareJobsWaitingToMerge as useJobsWaitingToMerge,
} from '@runhq/ui';
