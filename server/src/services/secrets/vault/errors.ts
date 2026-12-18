// server/src/services/secrets/vault/errors.ts

/** Base class for every vault failure. Messages are user-facing and say what to do. */
export class SecretVaultError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretVaultError';
  }
}

/**
 * The vault's key cannot be obtained or does not match the vault. Never
 * recovered from by minting a new key — that would orphan every stored secret.
 */
export class VaultKeyError extends SecretVaultError {
  constructor(message: string) {
    super(message);
    this.name = 'VaultKeyError';
  }
}

/**
 * A key source cannot be used on this host (no keychain, no D-Bus session, no
 * passphrase supplied). Only meaningful while CHOOSING a source for a new vault:
 * resolution moves on to the next source.
 */
export class KeySourceUnavailableError extends SecretVaultError {
  constructor(message: string) {
    super(message);
    this.name = 'KeySourceUnavailableError';
  }
}

/** A scope file failed authentication: wrong key, tampering, or a file moved between scopes. */
export class VaultIntegrityError extends SecretVaultError {
  constructor(message: string) {
    super(message);
    this.name = 'VaultIntegrityError';
  }
}

/** Importing a plaintext `.env` into the vault failed; the plaintext file was left in place. */
export class VaultMigrationError extends SecretVaultError {
  constructor(message: string) {
    super(message);
    this.name = 'VaultMigrationError';
  }
}
