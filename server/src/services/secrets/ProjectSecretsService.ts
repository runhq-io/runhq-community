// server/src/services/secrets/ProjectSecretsService.ts
/**
 * ProjectSecretsService — per-project Secret Variables. Consumed by workflow
 * nodes and agents.
 *
 * Where they are stored is the backend's business (SecretsPolicy.atRest):
 *   'plaintext-env'  the project folder's `.env` (EnvFileProjectSecretsBackend;
 *                    the default when constructed with an EnvSecretsStore).
 *   'encrypted'      the encrypted vault (vault/vaultSecretsBackends.ts).
 */
import { join } from 'node:path';
import { EnvSecretsStore, type SecretVar } from './EnvSecretsStore.js';

/** A project's on-disk folder is required to store secrets. */
export class NoProjectFolderError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} has no folder — set a project folder before adding secrets.`);
    this.name = 'NoProjectFolderError';
  }
}

/** Structural slice of ProjectService used here. */
export interface ProjectLookup {
  get(id: string): { startingFolder?: string | null } | null | undefined;
}

/** Storage for project secrets. `folder` is the project's startingFolder. */
export interface ProjectSecretsBackend {
  read(projectId: string, folder: string): SecretVar[];
  /** The secrets of the project whose folder is `folder` (engine run-start path). */
  readByFolder(folder: string): SecretVar[];
  write(projectId: string, folder: string, vars: SecretVar[]): void;
}

/** Today's behaviour: `<projectFolder>/.env`, git-ignored on write. */
export class EnvFileProjectSecretsBackend implements ProjectSecretsBackend {
  constructor(private readonly store: EnvSecretsStore) {}

  read(_projectId: string, folder: string): SecretVar[] {
    return this.store.read(join(folder, '.env'));
  }

  readByFolder(folder: string): SecretVar[] {
    return this.store.read(join(folder, '.env'));
  }

  write(_projectId: string, folder: string, vars: SecretVar[]): void {
    this.store.write(join(folder, '.env'), vars, { ensureGitignore: true });
  }
}

export class ProjectSecretsService {
  private readonly backend: ProjectSecretsBackend;

  /** Pass an EnvSecretsStore for the `.env` backend, or any ProjectSecretsBackend. */
  constructor(private projects: ProjectLookup, storage: EnvSecretsStore | ProjectSecretsBackend) {
    this.backend = storage instanceof EnvSecretsStore ? new EnvFileProjectSecretsBackend(storage) : storage;
  }

  private folderOf(projectId: string): string {
    const project = this.projects.get(projectId);
    const folder = project?.startingFolder;
    if (!folder) throw new NoProjectFolderError(projectId);
    return folder;
  }

  read(projectId: string): SecretVar[] {
    return this.backend.read(projectId, this.folderOf(projectId));
  }

  /** Read secrets directly from a known project folder (engine run-start path). */
  readByFolder(folder: string): SecretVar[] {
    return this.backend.readByFolder(folder);
  }

  replace(projectId: string, vars: SecretVar[]): void {
    this.backend.write(projectId, this.folderOf(projectId), vars);
  }
}
