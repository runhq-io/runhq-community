/**
 * Re-export shim — the PR-preview transport moved to `@runhq/ui`
 * (`src/git/prPreviewApi.ts`) so the app's job Preview control drives the same
 * workspace slot through the same requests.
 */
export {
  fetchPrPreviewState,
  startPrPreview,
  stopPrPreview,
  fetchPrPreviewWatch,
  watchPrPreview,
  unwatchPrPreview,
} from '@runhq/ui';
export type { StopPrPreviewResult, PrPreviewWatchState } from '@runhq/ui';
