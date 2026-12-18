/**
 * Re-export shim — the helper moved to `@runhq/server-protocol` (`storage.ts`)
 * when the Storage survey's rows started needing the same overwrite the Git
 * tab's rows get. One implementation, generic over the row.
 */
export { applyWorktreeMetrics } from '@runhq/server-protocol';
