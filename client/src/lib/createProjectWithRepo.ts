/**
 * Orchestrates "create project, optionally with a GitHub repo" — either an
 * existing repo the user picked (clone it in) or a brand-new one created
 * alongside the project.
 *
 * Dependency-injected (no React, no stores imported) so the rollback
 * semantics are unit-testable: when any GitHub step fails, the just-created
 * project is deleted again — the modal stays open with the error and no
 * orphan blank project is left behind.
 */

/** An existing repository, resolved to what the link step needs. */
export interface NewProjectGithubRepo {
  installationId: number;
  owner: string;
  repo: string;
  cloneUrl: string;
  defaultBranch: string;
}

/** A repository to create on GitHub, in the account of `installationId`. */
export interface NewGithubRepoDraft {
  installationId: number;
  name: string;
  private: boolean;
  /** `false` when the folder's own commits become the repo's history. Default: GitHub makes a first commit. */
  autoInit?: boolean;
}

export type NewProjectGithubSource =
  | ({ kind: 'existing' } & NewProjectGithubRepo)
  | ({ kind: 'create' } & NewGithubRepoDraft);

export interface NewProjectSubmitData {
  name: string;
  folderName: string;
  /** Present when the project should end up linked to a GitHub repo. */
  github?: NewProjectGithubSource;
}

export interface CreateProjectWithRepoDeps {
  createProject: (data: { name: string; folderName: string }) => Promise<string | null>;
  /** Create the repo on GitHub and resolve it to something `linkRepo` can clone. */
  createRepo: (draft: NewGithubRepoDraft) => Promise<NewProjectGithubRepo>;
  linkRepo: (projectId: string, repo: NewProjectGithubRepo) => Promise<unknown>;
  /** `confirmName` must be the project's name — the server requires it to delete. */
  deleteProject: (projectId: string, confirmName: string) => Promise<unknown>;
}

/** Returns the new project id; throws (after rollback) on failure. */
export async function createProjectMaybeLinkRepo(
  deps: CreateProjectWithRepoDeps,
  data: NewProjectSubmitData,
): Promise<string> {
  const id = await deps.createProject({ name: data.name, folderName: data.folderName });
  if (!id) throw new Error('Failed to create project');
  if (!data.github) return id;

  // Roll back so a failed GitHub step doesn't strand a blank project. The
  // original error is what the user needs to see — if the rollback itself
  // fails, the project is still reachable via Settings → GitHub. `data.name`
  // is exactly what the project was created with, so it satisfies the
  // server's name-confirmation check.
  const rollback = () => deps.deleteProject(id, data.name).catch(() => {});

  let repo: NewProjectGithubRepo;
  if (data.github.kind === 'create') {
    // The project is created BEFORE the repo on purpose: a blank project rolls
    // back cleanly, a repository on GitHub does not. GitHub's refusal (name
    // taken, missing permission) therefore leaves nothing behind.
    const { kind: _kind, ...draft } = data.github;
    try {
      repo = await deps.createRepo(draft);
    } catch (err) {
      await rollback();
      throw err instanceof Error ? err : new Error('Could not create the repository');
    }
  } else {
    const { kind: _kind, ...existing } = data.github;
    repo = existing;
  }

  try {
    await deps.linkRepo(id, repo);
  } catch (err) {
    await rollback();
    const reason = err instanceof Error ? err.message : 'Failed to clone repository';
    if (data.github.kind === 'create') {
      // The repo now exists and can't be undone from here; retrying with the
      // same name would only be refused as taken. Say so and point at the
      // import path that links it.
      throw new Error(
        `${repo.owner}/${repo.repo} was created on GitHub, but linking it to the project failed: ${reason}. `
        + 'Create the project again from that repository instead.',
      );
    }
    throw err instanceof Error ? err : new Error(reason);
  }
  return id;
}
