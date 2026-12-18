/**
 * What must never leave the workspace in words it sends outward — a coder's
 * `runhq say` / `milestone` / widget-post text, its session steps mirrored to a
 * widget, a support-agent study's answer — as the `ScrubOptions`
 * `scrubKnownSecrets` redacts.
 *
 * One gathering for every such path, so they can never disagree on what counts
 * as sensitive: every secret VALUE a job could read (the project's `.env` and
 * the server's), plus, for a job, its id, branch and the project's checkout.
 */
import type { ScrubOptions } from './statusUpdateScreen.js';

export interface SensitiveValueSources {
  projectSecretsService?: { read(projectId: string): Array<{ value: string }> } | null;
  serverSecretsService?: { read(): Array<{ value: string }> } | null;
  /** Secret values the server itself holds that a job can reach (a saved GitHub token): EditionRuntime.sensitiveValues. */
  heldSecrets?: (() => string[]) | null;
}

export interface JobScrubSources extends SensitiveValueSources {
  projectService?: { get(projectId: string): { startingFolder?: string | null } | null | undefined } | null;
}

export interface ScrubbableJob {
  id: string;
  projectId?: string | null;
  gitBranch?: string | null;
}

/** Read one secret store; a store that cannot be read (no project folder yet) holds nothing. */
function valuesOf(read: () => Array<{ value: string }>): string[] {
  try {
    return read().map((s) => s.value);
  } catch {
    return [];
  }
}

/** Every secret value readable from `projectId`'s workspace: the project's, the server's, and what the server holds. */
export function knownSensitiveValues(projectId: string | null, sources: SensitiveValueSources): string[] {
  const { projectSecretsService, serverSecretsService, heldSecrets } = sources;
  return [
    ...(projectSecretsService && projectId ? valuesOf(() => projectSecretsService.read(projectId)) : []),
    ...(serverSecretsService ? valuesOf(() => serverSecretsService.read()) : []),
    ...(heldSecrets ? valuesOf(() => heldSecrets().map((value) => ({ value }))) : []),
  ];
}

/** The scrub inputs for a job's outward words. */
export function jobScrubInputs(job: ScrubbableJob, sources: JobScrubSources): ScrubOptions {
  const projectId = job.projectId ?? null;
  const project = projectId ? sources.projectService?.get(projectId) : null;
  return {
    secretValues: knownSensitiveValues(projectId, sources),
    jobId: job.id,
    branchName: job.gitBranch ?? null,
    repoPaths: project?.startingFolder ? [project.startingFolder] : [],
  };
}
