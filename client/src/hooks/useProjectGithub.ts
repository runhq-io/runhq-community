/**
 * Re-export shim — the hook moved to `@runhq/ui`
 * (`src/git/useProjectGithub.ts`) so the mobile Git tab drives PRs through the
 * same code path. See `../api/githubApi`.
 */
export { useProjectGithub } from '@runhq/ui';
export type { AuditFixResult, ResolveConflictsResult, GithubInstallation, GithubRepo } from '@runhq/ui';
