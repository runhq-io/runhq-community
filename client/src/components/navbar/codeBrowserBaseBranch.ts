/**
 * Which revision the Git tab's Code sub-tab opens on.
 *
 * A review surface that silently opens the wrong branch is a serious defect — a
 * reviewer would sign off on code that isn't the code that ships. Pulled out of
 * `GitView` so the precedence is a testable rule rather than an inline `??`
 * chain buried in a component.
 */
import type { Project, ProjectGithubLink } from '@runhq/server-protocol';

/**
 * Seed the browser's ref, most authoritative first:
 *
 *  1. the project's base branch
 *  2. the GitHub link's default branch (project not fetched / not set)
 *  3. whatever the workspace has checked out (project not linked to a repo)
 *
 * On (1): `Project.baseBranch` is ALREADY resolved server-side as
 * `baseBranchOverride ?? githubDefaultBranch` (see `TankService`), so reading
 * that single field is what honours a project's override — a project overridden
 * to `develop` reports `baseBranch: 'develop'`. Consulting `baseBranchOverride`
 * separately here would be dead code that can never change the answer, and
 * would read as though the precedence were decided in the client.
 *
 * Returns null when nothing is known yet, so the caller can hold the browser
 * back rather than mounting it with no revision to read.
 */
export function seedCodeRef(
  project: Pick<Project, 'baseBranch'> | null | undefined,
  link: Pick<ProjectGithubLink, 'defaultBranch'> | null | undefined,
  currentBranch: string | null | undefined,
): string | null {
  return project?.baseBranch ?? link?.defaultBranch ?? currentBranch ?? null;
}
