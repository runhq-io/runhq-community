/**
 * Re-export shim. The coder-dispatch outcome handling moved to `@runhq/ui`
 * (`src/git/coderDispatch.ts`) when the phone's PR screen grew the same
 * "Sync in a job" action the web surfaces have — see `../api/githubApi` for
 * the same note. This module stays as the client's import path.
 */
export {
  serverSupportsGithubJobDispatch,
  shouldOfferConflictResolutionJob,
  BASE_SYNC_MESSAGES,
  applyConflictResolutionResult,
  runConflictResolution,
} from '@runhq/ui';
export type { ConflictResolutionHandlers, DispatchMessages } from '@runhq/ui';
