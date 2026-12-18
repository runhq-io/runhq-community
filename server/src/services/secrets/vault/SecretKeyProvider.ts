// server/src/services/secrets/vault/SecretKeyProvider.ts
/**
 * SecretKeyProvider — obtains the vault's master key and pins where it lives.
 *
 * `<dataDir>/secrets/vault.json` records, for the life of the vault:
 *   version, installId (→ keychain account), keySource, scrypt salt + params
 *   (passphrase only) and a key-check value HMAC-SHA256(key, "runhq-vault-key-check").
 *
 * First boot (no vault.json): try each source in order, first one that can
 * store AND read back a fresh key wins; persist vault.json (create-exclusive).
 *
 * Every later boot: use exactly the pinned source. If it is unavailable or
 * returns a key that fails the key-check, FAIL LOUDLY with what to do. A new
 * key is never minted for an existing vault — that would silently orphan
 * every secret encrypted under the old one. Likewise, encrypted scopes found
 * without a vault.json are an error, never a reason to start over.
 *
 * Per-source threat model: see keySources.ts.
 */
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { KeySourceUnavailableError, VaultKeyError } from './errors.js';
import { KEY_SOURCE_IDS, type KeySource, type KeySourceContext, type KeySourceId } from './keySources.js';
import { createPrivateFileExclusive, ensurePrivateDir, pathExists, readPrivateFile } from './privateFiles.js';
import { assertMasterKey, computeKeyCheck, keyMatchesCheck, validateScryptParams, type ScryptParams } from './vaultCrypto.js';

export const VAULT_METADATA_FILE = 'vault.json';
/** Encrypted scope files live under `<secretsDir>/scopes/`. */
export const SCOPES_DIR = 'scopes';
export const SCOPE_FILE_EXT = '.vault';

export interface VaultMetadata {
  version: 1;
  /** 32 hex chars; names this install's keychain item. */
  installId: string;
  keySource: KeySourceId;
  /** Hex HMAC-SHA256(masterKey, "runhq-vault-key-check"). */
  keyCheck: string;
  kdf?: ScryptParams;
  createdAt: string;
}

export interface ResolvedVaultKey {
  masterKey: Buffer;
  metadata: VaultMetadata;
  /** True when this call created the vault (first boot). */
  created: boolean;
}

/** `<dataDir>/secrets`. */
export function secretsDirOf(dataDir: string): string {
  return join(dataDir, 'secrets');
}

function accountFor(installId: string): string {
  return `vault-${installId}`;
}

function parseMetadata(raw: Buffer, path: string): VaultMetadata {
  let m: unknown;
  try {
    m = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new VaultKeyError(`${path} is not valid JSON. Restore it from a backup; it tells RunHQ where this vault's key is.`);
  }
  const o = m as Partial<VaultMetadata>;
  const ok =
    typeof o === 'object' && o !== null &&
    o.version === 1 &&
    typeof o.installId === 'string' && /^[0-9a-f]{32}$/.test(o.installId) &&
    typeof o.keySource === 'string' && (KEY_SOURCE_IDS as readonly string[]).includes(o.keySource) &&
    typeof o.keyCheck === 'string' && /^[0-9a-f]{64}$/.test(o.keyCheck) &&
    typeof o.createdAt === 'string';
  if (!ok) {
    throw new VaultKeyError(`${path} is not a valid RunHQ vault description (unknown version or missing fields). Restore it from a backup.`);
  }
  if (o.kdf !== undefined) validateScryptParams(o.kdf);
  return o as VaultMetadata;
}

/** True ⟺ any encrypted scope file exists under `<secretsDir>/scopes`. */
function hasEncryptedScopes(secretsDir: string): boolean {
  const root = join(secretsDir, SCOPES_DIR);
  if (!pathExists(root)) return false;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(join(dir, entry.name));
      else if (entry.name.endsWith(SCOPE_FILE_EXT)) return true;
    }
  }
  return false;
}

export class SecretKeyProvider {
  private readonly secretsDir: string;
  private readonly sources: readonly KeySource[];

  /**
   * @param sources  creation-preference order (defaultKeySources()); must
   *                 include every source an existing vault may be pinned to.
   */
  constructor(opts: { dataDir: string; sources: readonly KeySource[] }) {
    this.secretsDir = secretsDirOf(opts.dataDir);
    this.sources = opts.sources;
  }

  async resolve(): Promise<ResolvedVaultKey> {
    ensurePrivateDir(this.secretsDir);
    const metaPath = join(this.secretsDir, VAULT_METADATA_FILE);
    const raw = readPrivateFile(metaPath);
    if (raw) return { ...(await this.unlock(parseMetadata(raw, metaPath))), created: false };

    if (hasEncryptedScopes(this.secretsDir)) {
      throw new VaultKeyError(
        `${metaPath} is missing but encrypted secrets exist in ${join(this.secretsDir, SCOPES_DIR)}. ` +
        `Restore vault.json from a backup; RunHQ will not create a new key, because that would make those secrets unreadable.`,
      );
    }
    return this.create(metaPath);
  }

  private async unlock(metadata: VaultMetadata): Promise<Omit<ResolvedVaultKey, 'created'>> {
    const source = this.sources.find((s) => s.id === metadata.keySource);
    if (!source) {
      throw new VaultKeyError(`This vault's key is kept by "${metadata.keySource}", which this RunHQ build cannot use.`);
    }
    const ctx = this.context(metadata.installId);
    const masterKey = await source.load(ctx, { kdf: metadata.kdf });
    assertMasterKey(masterKey, source.label);
    if (!keyMatchesCheck(masterKey, metadata.keyCheck)) {
      throw new VaultKeyError(`The key from ${source.label} does not unlock this vault. ${source.mismatchHint}`);
    }
    return { masterKey, metadata };
  }

  private async create(metaPath: string): Promise<ResolvedVaultKey> {
    const installId = randomBytes(16).toString('hex');
    const ctx = this.context(installId);
    const skipped: string[] = [];
    for (const source of this.sources) {
      let created;
      try {
        created = await source.create(ctx);
      } catch (err) {
        if (err instanceof KeySourceUnavailableError) {
          skipped.push(`${source.label}: ${err.message}`);
          continue;
        }
        throw err;
      }
      assertMasterKey(created.key, source.label);
      const metadata: VaultMetadata = {
        version: 1,
        installId,
        keySource: source.id,
        keyCheck: computeKeyCheck(created.key),
        ...(created.kdf ? { kdf: created.kdf } : {}),
        createdAt: new Date().toISOString(),
      };
      if (createPrivateFileExclusive(metaPath, `${JSON.stringify(metadata, null, 2)}\n`)) {
        return { masterKey: created.key, metadata, created: true };
      }
      // Another process created the vault between our check and now: use theirs.
      const theirs = readPrivateFile(metaPath);
      if (!theirs) throw new VaultKeyError(`${metaPath} appeared and vanished while creating the vault; restart RunHQ.`);
      return { ...(await this.unlock(parseMetadata(theirs, metaPath))), created: false };
    }
    throw new VaultKeyError(`No place to keep the secrets key is usable on this host:\n  ${skipped.join('\n  ')}`);
  }

  private context(installId: string): KeySourceContext {
    return { secretsDir: this.secretsDir, account: accountFor(installId) };
  }
}
