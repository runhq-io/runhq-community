// server/src/services/secrets/vault/index.ts — encrypted secrets at rest (RunHQ Community).
export { SecretVault, VaultNamedSecretStore, assertValidScope, type NamedSecretStore } from './SecretVault.js';
export { SecretKeyProvider, secretsDirOf, type VaultMetadata, type ResolvedVaultKey } from './SecretKeyProvider.js';
export {
  KeyFileKeySource, LibsecretKeySource, MacKeychainKeySource, PassphraseKeySource, defaultKeySources,
  KEYCHAIN_SERVICE, PASSPHRASE_ENV_VAR, type KeySource, type KeySourceContext, type KeySourceId,
} from './keySources.js';
export { createSpawnCommandRunner, type CommandRunner, type CommandResult } from './commandRunner.js';
export {
  VaultProjectSecretsBackend, VaultServerSecretsBackend, SERVER_SCOPE, projectScope,
  type ProjectDirectory, type VaultBackendLogger,
} from './vaultSecretsBackends.js';
export {
  SecretVaultError, VaultKeyError, KeySourceUnavailableError, VaultIntegrityError, VaultMigrationError,
} from './errors.js';
