/**
 * Re-export shim — the workspace PR-preview slot (state, reducer, live
 * subscription) moved to `@runhq/ui` (`src/git/usePrPreviewSlot.ts`) so the
 * app's job Preview control reads the very same slot.
 */
export { usePrPreviewSlot, reduceSlot } from '@runhq/ui';
export type { SlotState, PrPreviewSlot } from '@runhq/ui';
