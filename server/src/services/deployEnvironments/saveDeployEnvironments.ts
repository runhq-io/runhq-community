/**
 * `PATCH /tanks/:id { deployConfig }` without the HTTP, for the writers that
 * edit environments on the server — the assistant and a job's coder: the same
 * sanitizing write (TankService), the same broadcast, so the Deploy settings
 * page and every client's project store see the change, and the change log
 * records what moved and who moved it.
 */
import type { DeployEnvironment, DeployEnvironmentChange, Project } from '@runhq/server-protocol';
import type { DeployEnvironmentActor, DeployEnvironmentChangeLog } from './DeployEnvironmentChangeLog.js';

export interface SavedDeployEnvironments {
  /** The environments as stored. */
  environments: DeployEnvironment[];
  /** What the save changed (empty when it changed nothing). */
  changes: DeployEnvironmentChange[];
}

export type SaveDeployEnvironments = (
  projectId: string,
  environments: DeployEnvironment[],
  actor: DeployEnvironmentActor,
) => SavedDeployEnvironments | null;

export function createSaveDeployEnvironments(deps: {
  projectService: { get(id: string): Project | null | undefined; update(id: string, input: { deployConfig: Project['deployConfig'] }): Project | null };
  emitProjectChange: (project: Project) => void;
  changeLog: Pick<DeployEnvironmentChangeLog, 'recordSave'>;
}): SaveDeployEnvironments {
  return (projectId, environments, actor) => {
    const before = deps.projectService.get(projectId);
    if (!before) return null;
    const prior = before.deployConfig?.environments ?? [];
    // Environments only: the project's audits ride along unchanged (the sanitizer drops any scoped to an environment
    // this save removed).
    const audits = before.deployConfig?.audits;
    const project = deps.projectService.update(projectId, { deployConfig: { environments, ...(audits?.length ? { audits } : {}) } });
    if (!project) return null;
    deps.emitProjectChange(project);
    const stored = project.deployConfig?.environments ?? [];
    return { environments: stored, changes: deps.changeLog.recordSave(projectId, prior, stored, actor) };
  };
}
