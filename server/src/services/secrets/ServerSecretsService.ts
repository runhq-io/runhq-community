// server/src/services/secrets/ServerSecretsService.ts
/**
 * ServerSecretsService — server-wide Secret Variables. Consumed by server-wide
 * MCP servers (injected into spawned MCP process env).
 *
 * Storage per SecretsPolicy.atRest:
 *   'plaintext-env'  `<dataDir>/.env` (EnvFileServerSecretsBackend; the default
 *                    when constructed as `new ServerSecretsService(dataDir, store)`).
 *   'encrypted'      the vault's `server` scope (vault/vaultSecretsBackends.ts).
 */
import { join } from 'node:path';
import type { EnvSecretsStore, SecretVar } from './EnvSecretsStore.js';

export interface ServerSecretsBackend {
  read(): SecretVar[];
  write(vars: SecretVar[]): void;
}

/** Today's behaviour: `<dataDir>/.env` (not a repo, so no .gitignore). */
export class EnvFileServerSecretsBackend implements ServerSecretsBackend {
  private readonly envPath: string;
  constructor(dataDir: string, private readonly store: EnvSecretsStore) {
    this.envPath = join(dataDir, '.env');
  }

  read(): SecretVar[] {
    return this.store.read(this.envPath);
  }

  write(vars: SecretVar[]): void {
    this.store.write(this.envPath, vars, { ensureGitignore: false });
  }
}

export class ServerSecretsService {
  private readonly backend: ServerSecretsBackend;

  constructor(dataDir: string, store: EnvSecretsStore);
  constructor(backend: ServerSecretsBackend);
  constructor(dataDirOrBackend: string | ServerSecretsBackend, store?: EnvSecretsStore) {
    if (typeof dataDirOrBackend === 'string') {
      if (!store) throw new TypeError('ServerSecretsService(dataDir, store): store is required');
      this.backend = new EnvFileServerSecretsBackend(dataDirOrBackend, store);
    } else {
      this.backend = dataDirOrBackend;
    }
  }

  read(): SecretVar[] {
    return this.backend.read();
  }

  replace(vars: SecretVar[]): void {
    this.backend.write(vars);
  }

  /** Flat { NAME: value } map for env injection. */
  asEnv(): Record<string, string> {
    return Object.fromEntries(this.read().map(v => [v.name, v.value]));
  }
}
