/**
 * Re-export shim — the PR verdict rules moved to `@runhq/ui`
 * (`src/git/jobPrStatus.ts`) so the app's job rows and header decide exactly as
 * the web's do.
 */
export {
  prHeaderStatus,
  ALREADY_MERGED_LABEL,
  toneAssertsMerged,
  toneSettlesMerge,
  branchHasNothingToMerge,
  jobRowPrTone,
  jobRowPrStatus,
  shouldShowHeaderPrVerdict,
  shouldOfferOpenPr,
  shouldShowMergeHint,
} from '@runhq/ui';
export type { PrHeaderTone, PrHeaderStatus, JobRowPrStatus } from '@runhq/ui';
