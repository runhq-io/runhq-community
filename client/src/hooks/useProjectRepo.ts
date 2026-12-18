/**
 * Re-export shim — the hook moved to `@runhq/ui` (`src/git/useProjectRepo.ts`)
 * so the mobile Git tab reads the repo through the same code path. See
 * `../api/repoApi`.
 */
export { useProjectRepo, RepoRequestError } from '@runhq/ui';
