// server/src/services/secrets/vault/SecretVault.ts
/**
 * SecretVault — named, encrypted lists of secrets ("scopes") at rest.
 *
 * Layout:  <dataDir>/secrets/                 0700
 *            vault.json                       key source + key-check (SecretKeyProvider)
 *            master.key                       only for the key-file source
 *            scopes/<seg>[/<seg>…].vault      0600, one file per scope
 *
 * Each scope file is a versioned JSON envelope around AES-256-GCM ciphertext:
 *   { "v": 1, "alg": "aes-256-gcm", "iv": b64, "tag": b64, "ct": b64 }
 * with a fresh random 96-bit IV per write and the scope name bound as AAD, so
 * a file copied or renamed into another scope fails authentication instead of
 * silently serving one project's secrets to another. Writes are atomic
 * (temp 0600 + fsync + rename).
 *
 * Scope names: `/`-separated segments of [A-Za-z0-9][A-Za-z0-9_.-]* (e.g.
 * `server`, `project/<projectId>`, `model-keys`, `github`) — no `..`, no
 * absolute paths, nothing that can leave the scopes directory.
 */
import { join } from 'node:path';
import type { SecretVar } from '../EnvSecretsStore.js';
import { SecretVaultError, VaultIntegrityError } from './errors.js';
import { SCOPES_DIR, SCOPE_FILE_EXT, SecretKeyProvider, secretsDirOf } from './SecretKeyProvider.js';
import { ensurePrivateDir, pathExists, readPrivateFile, removeFile, writePrivateFileAtomic } from './privateFiles.js';
import { deriveDataKey, open, seal, type SealedBox } from './vaultCrypto.js';

const ENVELOPE_VERSION = 1;
const SCOPE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MAX_SCOPE_SEGMENTS = 4;

interface ScopeEnvelope extends SealedBox {
  v: typeof ENVELOPE_VERSION;
  alg: 'aes-256-gcm';
}

/**
 * A flat namespace of named secrets (model API keys by provider, a GitHub
 * PAT, …). Backed by one vault scope per namespace.
 */
export interface NamedSecretStore {
  get(name: string): string | null;
  set(name: string, value: string): void;
  delete(name: string): void;
  list(): string[];
}

/** Valid NamedSecretStore names: printable identifiers, e.g. `anthropic`, `openai:default`, `ghp/owner`. */
const SECRET_KEY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,199}$/;

export function assertValidScope(scope: string): void {
  const segments = scope.split('/');
  if (segments.length > MAX_SCOPE_SEGMENTS || !segments.every((s) => SCOPE_SEGMENT_RE.test(s) && !s.includes('..'))) {
    throw new SecretVaultError(`Invalid secret scope name ${JSON.stringify(scope)}.`);
  }
}

function assertValidVars(vars: readonly SecretVar[]): void {
  const seen = new Set<string>();
  for (const v of vars) {
    if (typeof v?.name !== 'string' || v.name === '' || typeof v.value !== 'string') {
      throw new SecretVaultError('Every secret needs a non-empty string name and a string value.');
    }
    if (seen.has(v.name)) throw new SecretVaultError(`Duplicate secret name "${v.name}".`);
    seen.add(v.name);
  }
}

export class SecretVault {
  private readonly scopesDir: string;
  private readonly dataKey: Buffer;

  /** Resolve (or on first boot, create) the vault key and open the vault. */
  static async open(opts: { dataDir: string; keyProvider: SecretKeyProvider }): Promise<SecretVault> {
    const { masterKey } = await opts.keyProvider.resolve();
    return new SecretVault(opts.dataDir, masterKey);
  }

  /** Prefer {@link SecretVault.open}; this takes an already-verified master key. */
  constructor(dataDir: string, masterKey: Buffer) {
    this.scopesDir = join(secretsDirOf(dataDir), SCOPES_DIR);
    this.dataKey = deriveDataKey(masterKey);
  }

  hasScope(scope: string): boolean {
    return pathExists(this.scopePath(scope));
  }

  /** The scope's secrets in stored order; [] when the scope does not exist. */
  readScope(scope: string): SecretVar[] {
    const path = this.scopePath(scope);
    const raw = readPrivateFile(path);
    if (!raw) return [];
    const what = `Secret scope "${scope}"`;
    let envelope: ScopeEnvelope;
    try {
      envelope = JSON.parse(raw.toString('utf8')) as ScopeEnvelope;
    } catch {
      throw new VaultIntegrityError(`${what} (${path}) is not a vault file.`);
    }
    if (envelope?.v !== ENVELOPE_VERSION || envelope.alg !== 'aes-256-gcm' ||
        typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ct !== 'string') {
      throw new VaultIntegrityError(`${what} (${path}) has an unknown format version.`);
    }
    const plaintext = open(this.dataKey, envelope, this.aad(scope), what);
    const payload = JSON.parse(plaintext.toString('utf8')) as { vars?: unknown };
    if (!Array.isArray(payload.vars)) throw new VaultIntegrityError(`${what} decrypted to an unexpected shape.`);
    const vars = payload.vars.map((v: { name?: unknown; value?: unknown }) => ({ name: v?.name, value: v?.value })) as SecretVar[];
    assertValidVars(vars);
    return vars;
  }

  /** Replace the scope's full contents. An empty list still writes (an existing, empty scope). */
  writeScope(scope: string, vars: readonly SecretVar[]): void {
    const path = this.scopePath(scope);
    assertValidVars(vars);
    ensurePrivateDir(this.scopesDir);
    const segments = scope.split('/');
    for (let i = 1; i < segments.length; i++) ensurePrivateDir(join(this.scopesDir, ...segments.slice(0, i)));
    const plaintext = Buffer.from(JSON.stringify({ vars: vars.map(({ name, value }) => ({ name, value })) }), 'utf8');
    const envelope: ScopeEnvelope = { v: ENVELOPE_VERSION, alg: 'aes-256-gcm', ...seal(this.dataKey, plaintext, this.aad(scope)) };
    writePrivateFileAtomic(path, `${JSON.stringify(envelope)}\n`);
  }

  /** Remove the scope; true when it existed. */
  deleteScope(scope: string): boolean {
    return removeFile(this.scopePath(scope));
  }

  /** A NamedSecretStore over the scope `namespace`. */
  namedStore(namespace: string): NamedSecretStore {
    assertValidScope(namespace);
    return new VaultNamedSecretStore(this, namespace);
  }

  private scopePath(scope: string): string {
    assertValidScope(scope);
    return join(this.scopesDir, ...scope.split('/')) + SCOPE_FILE_EXT;
  }

  private aad(scope: string): Buffer {
    return Buffer.from(`runhq-vault:v${ENVELOPE_VERSION}:scope:${scope}`, 'utf8');
  }
}

export class VaultNamedSecretStore implements NamedSecretStore {
  constructor(private readonly vault: SecretVault, private readonly scope: string) {}

  get(name: string): string | null {
    this.assertName(name);
    return this.vault.readScope(this.scope).find((v) => v.name === name)?.value ?? null;
  }

  set(name: string, value: string): void {
    this.assertName(name);
    if (typeof value !== 'string' || value === '') throw new SecretVaultError(`Secret "${name}" needs a non-empty value; use delete() to remove it.`);
    const vars = this.vault.readScope(this.scope);
    const i = vars.findIndex((v) => v.name === name);
    if (i >= 0) vars[i] = { name, value };
    else vars.push({ name, value });
    this.vault.writeScope(this.scope, vars);
  }

  delete(name: string): void {
    this.assertName(name);
    const vars = this.vault.readScope(this.scope);
    const rest = vars.filter((v) => v.name !== name);
    if (rest.length === vars.length) return;
    if (rest.length === 0) this.vault.deleteScope(this.scope);
    else this.vault.writeScope(this.scope, rest);
  }

  list(): string[] {
    return this.vault.readScope(this.scope).map((v) => v.name);
  }

  private assertName(name: string): void {
    if (!SECRET_KEY_NAME_RE.test(name)) throw new SecretVaultError(`Invalid secret name ${JSON.stringify(name)}.`);
  }
}
