// server/src/services/secrets/createSecretsServices.ts
/**
 * One call per edition wires the Secret Variables services:
 *
 *   SecretsPolicy.atRest = 'plaintext-env'  (Cloud)      exactly today: project
 *       folder `.env` + `<dataDir>/.env`. No vault, no key, nothing new on disk.
 *   SecretsPolicy.atRest = 'encrypted'      (Community)  the AES-256-GCM vault
 *       under `<dataDir>/secrets`, key from the OS keychain → passphrase → key
 *       file (vault/keySources.ts); existing `.env` files migrate on first touch.
 */
import type { SecretsPolicy } from '../../edition/agentSafety.js';
import { EnvSecretsStore } from './EnvSecretsStore.js';
import { ProjectSecretsService, type ProjectLookup } from './ProjectSecretsService.js';
import { ServerSecretsService } from './ServerSecretsService.js';
import { createSpawnCommandRunner } from './vault/commandRunner.js';
import { defaultKeySources, type KeySource, type KeySourceId } from './vault/keySources.js';
import { SecretKeyProvider } from './vault/SecretKeyProvider.js';
import { SecretVault } from './vault/SecretVault.js';
import {
  VaultProjectSecretsBackend, VaultServerSecretsBackend, type ProjectDirectory, type VaultBackendLogger,
} from './vault/vaultSecretsBackends.js';

export interface CreateSecretsServicesOptions {
  policy: SecretsPolicy;
  dataDir: string;
  /** `get` resolves a project's folder; `list` maps a folder back to its project (encrypted mode). */
  projects: ProjectLookup & ProjectDirectory;
  /**
   * The server process environment. Required for 'encrypted': supplies
   * RUNHQ_SECRETS_PASSPHRASE, and the environment `secret-tool` runs with
   * (DBUS_SESSION_BUS_ADDRESS, PATH). Unused for 'plaintext-env'.
   */
  env?: NodeJS.ProcessEnv;
  /** Override the key sources (tests, or a host with a custom key store). */
  keySources?: readonly KeySource[];
  platform?: NodeJS.Platform;
  log?: VaultBackendLogger;
}

export interface SecretsServices {
  projectSecretsService: ProjectSecretsService;
  serverSecretsService: ServerSecretsService;
  /** The encrypted vault ('encrypted' only) — for NamedSecretStores (model keys, GitHub PAT). */
  vault: SecretVault | null;
  /** Where the vault key lives ('encrypted' only), for the boot log. */
  keySource: KeySourceId | null;
}

export async function createSecretsServices(opts: CreateSecretsServicesOptions): Promise<SecretsServices> {
  const envSecretsStore = new EnvSecretsStore();

  if (opts.policy.atRest === 'plaintext-env') {
    return {
      projectSecretsService: new ProjectSecretsService(opts.projects, envSecretsStore),
      serverSecretsService: new ServerSecretsService(opts.dataDir, envSecretsStore),
      vault: null,
      keySource: null,
    };
  }

  if (!opts.env && !opts.keySources) {
    throw new TypeError("createSecretsServices: 'encrypted' needs `env` (the server's process environment) to find the vault key");
  }
  const sources = opts.keySources ?? defaultKeySources({
    env: opts.env!,
    platform: opts.platform ?? process.platform,
    run: createSpawnCommandRunner(opts.env!),
  });
  const keyProvider = new SecretKeyProvider({ dataDir: opts.dataDir, sources });
  const { masterKey, metadata } = await keyProvider.resolve();
  const vault = new SecretVault(opts.dataDir, masterKey);
  const log = opts.log ?? { warn: (m: string) => console.warn(m) };

  return {
    projectSecretsService: new ProjectSecretsService(
      opts.projects, new VaultProjectSecretsBackend(vault, opts.projects, envSecretsStore, log),
    ),
    serverSecretsService: new ServerSecretsService(new VaultServerSecretsBackend(vault, opts.dataDir, envSecretsStore, log)),
    vault,
    keySource: metadata.keySource,
  };
}
