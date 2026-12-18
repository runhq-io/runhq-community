import type { DeployEnvironment } from './index.js';

/**
 * The branch an environment actually ships. The settings form leaves Branch
 * optional (its placeholder names the base), and an environment saved without
 * one deploys the project's checkout — its base branch. Reading the raw field
 * instead turned a blank into "no branch": the run recorded no commit, so the
 * deploy's merged-branch scan had no range and never ran, and tickets merged
 * outside a pull request were never promoted however often the project
 * deployed. Null only when neither is known.
 */
export function deployEnvironmentBranch(
  env: Pick<DeployEnvironment, 'branch'>,
  project: { baseBranch?: string | null } | null | undefined,
): string | null {
  return env.branch?.trim() || project?.baseBranch?.trim() || null;
}

/**
 * Work merged into `mergedInto` that no deploy environment ships: the
 * environments' names and the branches they do ship — or null when one of them
 * ships `mergedInto`, or there are none to judge by.
 *
 * A deploy marks a ticket Deployed only when the ticket's work is in the commit
 * it shipped. A pull request into a branch no environment deploys (the repo's
 * default is `develop`, every environment ships `main`) never reaches that
 * commit, so its ticket stays Merged through any number of successful deploys
 * until that branch is merged onward.
 */
export function undeployedMergeBranch(
  environments: ReadonlyArray<Pick<DeployEnvironment, 'name' | 'branch'>>,
  project: { baseBranch?: string | null } | null | undefined,
  mergedInto: string | null | undefined,
): { environments: string[]; branches: string[] } | null {
  const target = mergedInto?.trim();
  if (!target || environments.length === 0) return null;
  const branches = environments.map((env) => deployEnvironmentBranch(env, project));
  if (branches.some((b) => b === null || b === target)) return null;
  return {
    environments: environments.map((env) => env.name),
    branches: [...new Set(branches as string[])],
  };
}

/**
 * The fields of a deploy environment a change record names — every field a
 * person, the assistant or a job can edit. `color` is the settings page's alone.
 */
export const DEPLOY_ENVIRONMENT_FIELDS = ['name', 'branch', 'command', 'testCommand', 'url', 'onDeploySuccess', 'color'] as const;
export type DeployEnvironmentField = (typeof DEPLOY_ENVIRONMENT_FIELDS)[number];

/** One field as a change left it. Null: the field was empty (absent) on that side. */
export interface DeployEnvironmentFieldChange {
  field: DeployEnvironmentField;
  before: string | null;
  after: string | null;
}

/**
 * Who made a change to a deploy environment:
 *  - `person`: someone saving Settings › Deploy (or anything else that calls `PATCH /tanks/:id` as them);
 *  - `assistant`: the workspace assistant, acting for `userId`;
 *  - `job`: a job's coder (`runhq deploy env update`), allowed because the job's starter, `userId`, may manage the project.
 */
export type DeployEnvironmentChangeSource = 'person' | 'assistant' | 'job';

/**
 * One change to one deploy environment — its audit trail (Settings › Deploy shows an environment's history; `runhq
 * deploy env <id>` prints it). `added` and `removed` list every field the environment had; `changed` only the fields
 * that moved.
 */
export interface DeployEnvironmentChange {
  id: string;
  projectId: string;
  environmentId: string;
  /** Its name after the change (before it, for a removal). */
  environmentName: string;
  kind: 'added' | 'changed' | 'removed';
  changes: DeployEnvironmentFieldChange[];
  source: DeployEnvironmentChangeSource;
  /** The person: who saved, who the assistant acted for, or who started the job. Null when unknown. */
  userId: string | null;
  userName: string | null;
  /** The job whose coder made it (`source: 'job'`). */
  jobId: string | null;
  /** Epoch ms. */
  at: number;
}
