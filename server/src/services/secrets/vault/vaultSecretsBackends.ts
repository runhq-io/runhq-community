// server/src/services/secrets/vault/vaultSecretsBackends.ts
/**
 * Vault-backed storage for ProjectSecretsService / ServerSecretsService
 * (SecretsPolicy.atRest = 'encrypted').
 *
 *   project secrets → scope `project/<projectId>`   (plaintext source: `<startingFolder>/.env`)
 *   server secrets  → scope `server`                (plaintext source: `<dataDir>/.env`)
 *
 * Transparent migration: the first time a scope is touched and it has no vault
 * file yet, an existing plaintext `.env` is imported — parsed, written
 * encrypted, read back and compared — and only THEN unlinked. If any step
 * before the unlink fails, the half-written scope is rolled back, the
 * plaintext stays exactly where it was, and the call throws: data is never
 * lost. Unlinking removes the file from the filesystem namespace; remnants in
 * free blocks (copy-on-write filesystems, SSD wear levelling, snapshots,
 * backups taken earlier) are outside what a userspace process can erase and
 * out of scope here.
 *
 * Once a scope exists the vault is authoritative and nothing here writes,
 * reads or deletes a `.env` again — a `.env` a person creates afterwards (say,
 * for their own dev server) is theirs and is left alone.
 */
import { lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { assertValidSecretVars, type EnvSecretsStore, type SecretVar } from '../EnvSecretsStore.js';
import type { ProjectSecretsBackend } from '../ProjectSecretsService.js';
import type { ServerSecretsBackend } from '../ServerSecretsService.js';
import { SecretVaultError, VaultMigrationError } from './errors.js';
import { removeFile } from './privateFiles.js';
import type { SecretVault } from './SecretVault.js';

export interface VaultBackendLogger {
  warn(message: string): void;
}

/** Every project of this server with its folder — resolves `readByFolder` to a project. */
export interface ProjectDirectory {
  list(): ReadonlyArray<{ id: string; startingFolder?: string | null }>;
}

export const SERVER_SCOPE = 'server';
export function projectScope(projectId: string): string {
  return `project/${projectId}`;
}

function sameVars(a: readonly SecretVar[], b: readonly SecretVar[]): boolean {
  return a.length === b.length && a.every((v, i) => v.name === b[i].name && v.value === b[i].value);
}

/** lstat-based: a symlinked or non-regular `.env` is never imported or unlinked. */
function plaintextState(path: string): 'absent' | 'file' | 'other' {
  try {
    return lstatSync(path).isFile() ? 'file' : 'other';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw err;
  }
}

/**
 * Ensure `scope` exists in the vault, importing `plaintextPath` if it is the
 * scope's first touch. Returns true when the scope exists afterwards.
 */
function migrateIfNeeded(
  vault: SecretVault, scope: string, plaintextPath: string, envStore: EnvSecretsStore, log: VaultBackendLogger,
): boolean {
  if (vault.hasScope(scope)) return true;
  const state = plaintextState(plaintextPath);
  if (state === 'absent') return false;
  if (state === 'other') {
    throw new VaultMigrationError(
      `${plaintextPath} is a symlink or not a regular file, so it was not moved into the encrypted vault. ` +
      `Replace it with a regular file (or remove it) and try again.`,
    );
  }

  const vars = envStore.read(plaintextPath);
  try {
    vault.writeScope(scope, vars);
    if (!sameVars(vault.readScope(scope), vars)) throw new Error('the encrypted copy did not read back identically');
  } catch (err) {
    let rollback = '';
    try {
      vault.deleteScope(scope);
    } catch (rbErr) {
      rollback = ` Removing the partial encrypted copy also failed (${(rbErr as Error).message}); delete it by hand before retrying.`;
    }
    throw new VaultMigrationError(
      `Couldn't move ${plaintextPath} into the encrypted vault (${(err as Error).message}). The plaintext file was left in place.${rollback}`,
    );
  }

  try {
    removeFile(plaintextPath);
  } catch (err) {
    // The secrets are safe in the vault, which is now authoritative; only the
    // stale plaintext copy survives. Say so, loudly, rather than fail the read.
    log.warn(`[secrets] Moved ${plaintextPath} into the encrypted vault but could not delete the plaintext file (${(err as Error).message}). Delete it by hand.`);
  }
  return true;
}

export class VaultProjectSecretsBackend implements ProjectSecretsBackend {
  constructor(
    private readonly vault: SecretVault,
    private readonly projects: ProjectDirectory,
    private readonly envStore: EnvSecretsStore,
    private readonly log: VaultBackendLogger,
  ) {}

  read(projectId: string, folder: string): SecretVar[] {
    const scope = projectScope(projectId);
    return migrateIfNeeded(this.vault, scope, join(folder, '.env'), this.envStore, this.log) ? this.vault.readScope(scope) : [];
  }

  readByFolder(folder: string): SecretVar[] {
    const target = resolve(folder);
    const owners = this.projects.list().filter((p) => p.startingFolder && resolve(p.startingFolder) === target);
    if (owners.length === 0) return [];
    if (owners.length > 1) {
      throw new SecretVaultError(
        `Projects ${owners.map((p) => p.id).join(', ')} share the folder ${folder}, and encrypted secrets are kept per project — read them by project id.`,
      );
    }
    return this.read(owners[0].id, owners[0].startingFolder!);
  }

  write(projectId: string, folder: string, vars: SecretVar[]): void {
    assertValidSecretVars(vars);
    const scope = projectScope(projectId);
    // Import first so a superseded plaintext `.env` is removed, never left behind.
    migrateIfNeeded(this.vault, scope, join(folder, '.env'), this.envStore, this.log);
    this.vault.writeScope(scope, vars);
  }
}

export class VaultServerSecretsBackend implements ServerSecretsBackend {
  private readonly plaintextPath: string;

  constructor(
    private readonly vault: SecretVault,
    dataDir: string,
    private readonly envStore: EnvSecretsStore,
    private readonly log: VaultBackendLogger,
  ) {
    this.plaintextPath = join(dataDir, '.env');
  }

  read(): SecretVar[] {
    return migrateIfNeeded(this.vault, SERVER_SCOPE, this.plaintextPath, this.envStore, this.log) ? this.vault.readScope(SERVER_SCOPE) : [];
  }

  write(vars: SecretVar[]): void {
    assertValidSecretVars(vars);
    migrateIfNeeded(this.vault, SERVER_SCOPE, this.plaintextPath, this.envStore, this.log);
    this.vault.writeScope(SERVER_SCOPE, vars);
  }
}
