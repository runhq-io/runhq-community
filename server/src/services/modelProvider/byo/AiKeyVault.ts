/**
 * Where the API keys and gateway tokens the owner gives the server live: the
 * server's secrets store (`EnvSecretsStore`, whatever it keeps at rest), in a
 * file of their own under the data dir — `<dataDir>/ai-keys.env`, 0600.
 *
 * Not the server-wide Secret Variables (`ServerSecretsService`, `<dataDir>/.env`):
 * those are injected into every server-wide MCP process's environment, and a
 * model key must reach its provider's endpoint and nothing else. Nothing reads
 * this file but the providers and gateways it was given for: no route returns
 * a value (only whether one is set), and nothing logs one.
 *
 * A key is named by a ref the owning record derives (`MODEL_PROVIDER_…`,
 * `CODER_GATEWAY_…`): a secret name, so the store's own name rules apply.
 */
import { join } from 'node:path';
import type { SecretVar } from '../../secrets/EnvSecretsStore.js';

/** The slice of `EnvSecretsStore` this uses. */
export interface SecretFileStore {
  read(filePath: string): SecretVar[];
  write(filePath: string, vars: SecretVar[], opts: { ensureGitignore: boolean }): void;
}

export const AI_KEYS_FILE = 'ai-keys.env';

export class AiKeyVault {
  private readonly file: string;

  constructor(dataDir: string, private readonly store: SecretFileStore) {
    this.file = join(dataDir, AI_KEYS_FILE);
  }

  get(ref: string): string | null {
    return this.store.read(this.file).find((v) => v.name === ref)?.value ?? null;
  }

  has(ref: string): boolean {
    return this.get(ref) !== null;
  }

  set(ref: string, value: string): void {
    const vars = this.store.read(this.file).filter((v) => v.name !== ref);
    this.store.write(this.file, [...vars, { name: ref, value }], { ensureGitignore: false });
  }

  delete(ref: string): void {
    const vars = this.store.read(this.file);
    const rest = vars.filter((v) => v.name !== ref);
    if (rest.length !== vars.length) this.store.write(this.file, rest, { ensureGitignore: false });
  }
}
