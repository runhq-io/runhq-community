// server/src/services/secrets/vault/keySources.ts
/**
 * Where the vault's 32-byte master key lives. Tried in this order when a vault
 * is first created; the chosen source is then pinned in vault.json for good
 * (see SecretKeyProvider).
 *
 * Threat model per source — what each one does and does NOT protect against:
 *
 *   macos-keychain  The key is a generic-password item in the user's login
 *                   keychain, encrypted by the OS and unlocked with the login
 *                   session. Other local users cannot read it; a copy of the
 *                   data dir (backup, stolen disk image) is useless without the
 *                   keychain. A process running as the same user can ask for
 *                   it (items added by `security` are readable by `security`).
 *
 *   libsecret       Same idea on Linux desktops: the key sits in the Secret
 *                   Service (GNOME Keyring / KWallet), encrypted with the login
 *                   password and unlocked with the session. Requires a D-Bus
 *                   session, so headless boxes and containers fall through.
 *                   Same-uid processes on the session bus can read it.
 *
 *   passphrase      The key is scrypt(passphrase, salt) and never touches disk
 *                   (only the salt + parameters do). Protects backups and disk
 *                   copies fully. The passphrase arrives through the server's
 *                   environment (RUNHQ_SECRETS_PASSPHRASE), so anything that can
 *                   read this process's environment — the same uid via
 *                   /proc/<pid>/environ, root — can see it.
 *
 *   key-file        `<dataDir>/secrets/master.key`, 0600 inside a 0700 dir.
 *                   Protects against other local users (permissions) and
 *                   against a backup or copy of the encrypted scope files that
 *                   leaves out the key file. Does NOT protect against anything
 *                   running as the same uid (or root), nor a copy of the whole
 *                   secrets dir. The fallback that always works — containers,
 *                   CI, headless servers.
 */
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { CommandResult, CommandRunner } from './commandRunner.js';
import { KeySourceUnavailableError, VaultKeyError } from './errors.js';
import { createPrivateFileExclusive, ensurePrivateDir, readPrivateFile } from './privateFiles.js';
import {
  DEFAULT_SCRYPT_COST, MASTER_KEY_BYTES, assertMasterKey, deriveKeyFromPassphrase, newScryptParams, type ScryptParams,
} from './vaultCrypto.js';

export type KeySourceId = 'macos-keychain' | 'libsecret' | 'passphrase' | 'key-file';

export const KEY_SOURCE_IDS: readonly KeySourceId[] = ['macos-keychain', 'libsecret', 'passphrase', 'key-file'];

export interface KeySourceContext {
  /** `<dataDir>/secrets` — 0700. */
  secretsDir: string;
  /** Per-install account name, so two installs on one machine never share a keychain item. */
  account: string;
}

export interface CreatedKey {
  key: Buffer;
  /** Present only for passphrase-derived keys; persisted in vault.json. */
  kdf?: ScryptParams;
}

export interface KeySource {
  readonly id: KeySourceId;
  /** Human name used in error messages. */
  readonly label: string;
  /** What to tell a person whose key from this source does not match the vault. */
  readonly mismatchHint: string;
  /**
   * Mint the key for a NEW vault and store it in this source, verifying it
   * reads back. Throws KeySourceUnavailableError when this source cannot be
   * used on this host — resolution then moves on to the next source.
   */
  create(ctx: KeySourceContext): Promise<CreatedKey>;
  /** Fetch the key of an EXISTING vault. Throws VaultKeyError, with what to do, when it can't. */
  load(ctx: KeySourceContext, stored: { kdf?: ScryptParams }): Promise<Buffer>;
}

/** Keychain service name shared by every RunHQ Community install; the account tells installs apart. */
export const KEYCHAIN_SERVICE = 'io.runhq.community.secrets';
/** Generous: an unlocked keychain answers in milliseconds, a dead D-Bus never does. */
const OS_STORE_TIMEOUT_MS = 15_000;
/** Names that are safe as a single `security -i` token and as a secret-tool attribute. */
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeToken(value: string, what: string): void {
  if (!SAFE_TOKEN_RE.test(value)) throw new Error(`Invalid keychain ${what}: ${JSON.stringify(value)}`);
}

function describeFailure(r: CommandResult): string {
  if (r.failure === 'not-found') return 'the command is not installed';
  if (r.failure === 'timeout') return 'it did not answer in time';
  if (r.failure === 'spawn-error') return `it could not be started (${r.stderr.trim()})`;
  return `exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ''}`;
}

/** The key is stored in OS key stores as 64 lowercase hex chars — printable, so it reads back verbatim. */
function parseHexKey(text: string, origin: string): Buffer {
  const hex = text.trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new VaultKeyError(`The vault key read from ${origin} is not a 64-character hex key; the item was changed or is not RunHQ's.`);
  }
  return Buffer.from(hex, 'hex');
}

// ── macOS Keychain ───────────────────────────────────────────────────────────

export class MacKeychainKeySource implements KeySource {
  readonly id = 'macos-keychain' as const;
  readonly label = 'the macOS Keychain';
  readonly mismatchHint = 'The Keychain item was replaced. Restore it, or the original vault.json, from a backup.';
  private readonly run: CommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly securityPath: string;
  private readonly service: string;
  private readonly timeoutMs: number;

  constructor(opts: { run: CommandRunner; platform: NodeJS.Platform; securityPath?: string; service?: string; timeoutMs?: number }) {
    this.run = opts.run;
    this.platform = opts.platform;
    this.securityPath = opts.securityPath ?? '/usr/bin/security';
    this.service = opts.service ?? KEYCHAIN_SERVICE;
    this.timeoutMs = opts.timeoutMs ?? OS_STORE_TIMEOUT_MS;
    assertSafeToken(this.service, 'service');
  }

  async create(ctx: KeySourceContext): Promise<CreatedKey> {
    if (this.platform !== 'darwin') throw new KeySourceUnavailableError('The macOS Keychain exists only on macOS.');
    assertSafeToken(ctx.account, 'account');
    const key = randomBytes(MASTER_KEY_BYTES);
    // `security -i` reads its commands from stdin, so the key never appears on
    // argv (visible to every local user via `ps`). Stored as hex text so that
    // `find-generic-password -w` prints it back verbatim.
    const add = await this.run(this.securityPath, ['-i'], {
      input: `add-generic-password -U -a ${ctx.account} -s ${this.service} -w ${key.toString('hex')}\n`,
      timeoutMs: this.timeoutMs,
    });
    if (add.failure || add.exitCode !== 0) {
      throw new KeySourceUnavailableError(`The macOS Keychain refused the key (${describeFailure(add)}).`);
    }
    let readBack: Buffer;
    try {
      readBack = await this.load(ctx);
    } catch (err) {
      await this.remove(ctx);
      throw new KeySourceUnavailableError(`The macOS Keychain stored the key but did not return it: ${(err as Error).message}`);
    }
    if (!readBack.equals(key)) {
      await this.remove(ctx);
      throw new KeySourceUnavailableError('The macOS Keychain returned a different key than was stored.');
    }
    return { key };
  }

  async load(ctx: KeySourceContext): Promise<Buffer> {
    assertSafeToken(ctx.account, 'account');
    if (this.platform !== 'darwin') {
      throw new VaultKeyError(
        `This vault's key is in the macOS Keychain, and this host is not macOS. Run RunHQ on the Mac that created this data directory.`,
      );
    }
    const r = await this.run(this.securityPath, ['find-generic-password', '-a', ctx.account, '-s', this.service, '-w'], { timeoutMs: this.timeoutMs });
    if (r.failure || r.exitCode !== 0) {
      throw new VaultKeyError(
        `Couldn't read the vault key from the macOS Keychain (service ${this.service}, account ${ctx.account}; ${describeFailure(r)}). ` +
        `Unlock your login keychain and restart RunHQ. Do not delete the secrets folder — without this key nothing in it can be read.`,
      );
    }
    return parseHexKey(r.stdout, 'the macOS Keychain');
  }

  /** Best-effort cleanup of an item that failed its round-trip; it holds no data anything depends on. */
  private async remove(ctx: KeySourceContext): Promise<void> {
    await this.run(this.securityPath, ['delete-generic-password', '-a', ctx.account, '-s', this.service], { timeoutMs: this.timeoutMs });
  }
}

// ── Linux Secret Service (libsecret) ─────────────────────────────────────────

export class LibsecretKeySource implements KeySource {
  readonly id = 'libsecret' as const;
  readonly label = 'the desktop keyring (Secret Service)';
  readonly mismatchHint = 'The keyring item was replaced. Restore it, or the original vault.json, from a backup.';
  private readonly run: CommandRunner;
  private readonly platform: NodeJS.Platform;
  private readonly secretToolPath: string;
  private readonly service: string;
  private readonly timeoutMs: number;

  constructor(opts: { run: CommandRunner; platform: NodeJS.Platform; secretToolPath?: string; service?: string; timeoutMs?: number }) {
    this.run = opts.run;
    this.platform = opts.platform;
    this.secretToolPath = opts.secretToolPath ?? 'secret-tool';
    this.service = opts.service ?? KEYCHAIN_SERVICE;
    this.timeoutMs = opts.timeoutMs ?? OS_STORE_TIMEOUT_MS;
    assertSafeToken(this.service, 'service');
  }

  private get supported(): boolean {
    return this.platform !== 'darwin' && this.platform !== 'win32';
  }

  async create(ctx: KeySourceContext): Promise<CreatedKey> {
    if (!this.supported) throw new KeySourceUnavailableError('The Secret Service is a Linux/BSD desktop facility.');
    assertSafeToken(ctx.account, 'account');
    const key = randomBytes(MASTER_KEY_BYTES);
    // secret-tool reads the secret from stdin (all of it when stdin is not a
    // tty), so the key never appears on argv. No trailing newline: it would be stored.
    const store = await this.run(
      this.secretToolPath,
      ['store', `--label=RunHQ Community secrets (${ctx.account})`, 'service', this.service, 'account', ctx.account],
      { input: key.toString('hex'), timeoutMs: this.timeoutMs },
    );
    if (store.failure || store.exitCode !== 0) {
      throw new KeySourceUnavailableError(`The Secret Service is not usable here (${describeFailure(store)}).`);
    }
    let readBack: Buffer;
    try {
      readBack = await this.load(ctx);
    } catch (err) {
      await this.remove(ctx);
      throw new KeySourceUnavailableError(`The Secret Service stored the key but did not return it: ${(err as Error).message}`);
    }
    if (!readBack.equals(key)) {
      await this.remove(ctx);
      throw new KeySourceUnavailableError('The Secret Service returned a different key than was stored.');
    }
    return { key };
  }

  async load(ctx: KeySourceContext): Promise<Buffer> {
    assertSafeToken(ctx.account, 'account');
    if (!this.supported) {
      throw new VaultKeyError(`This vault's key is in a Linux desktop keyring (Secret Service), which this host does not have. Run RunHQ on the machine that created this data directory.`);
    }
    const r = await this.run(this.secretToolPath, ['lookup', 'service', this.service, 'account', ctx.account], { timeoutMs: this.timeoutMs });
    if (r.failure || r.exitCode !== 0 || r.stdout.trim() === '') {
      throw new VaultKeyError(
        `Couldn't read the vault key from the desktop keyring (service ${this.service}, account ${ctx.account}; ` +
        `${r.failure || r.exitCode !== 0 ? describeFailure(r) : 'no such item'}). ` +
        `Start RunHQ from your logged-in desktop session (it needs D-Bus and an unlocked keyring). ` +
        `Do not delete the secrets folder — without this key nothing in it can be read.`,
      );
    }
    return parseHexKey(r.stdout, 'the desktop keyring');
  }

  private async remove(ctx: KeySourceContext): Promise<void> {
    await this.run(this.secretToolPath, ['clear', 'service', this.service, 'account', ctx.account], { timeoutMs: this.timeoutMs });
  }
}

// ── Passphrase ───────────────────────────────────────────────────────────────

/** Below this, scrypt cannot make up for the guessability of the passphrase itself. */
export const MIN_PASSPHRASE_LENGTH = 12;

export class PassphraseKeySource implements KeySource {
  readonly id = 'passphrase' as const;
  readonly label: string;
  readonly mismatchHint: string;
  private readonly passphrase: string | undefined;
  private readonly envVarName: string;
  private readonly cost: { N: number; r: number; p: number };

  /**
   * @param passphrase  as supplied by the composition root (undefined/'' = none).
   * @param envVarName  where the operator sets it — named in every error message.
   */
  constructor(opts: { passphrase: string | undefined; envVarName: string; cost?: { N: number; r: number; p: number } }) {
    this.passphrase = opts.passphrase || undefined;
    this.envVarName = opts.envVarName;
    this.cost = opts.cost ?? DEFAULT_SCRYPT_COST;
    this.label = `the passphrase in ${opts.envVarName}`;
    this.mismatchHint = `${opts.envVarName} is not the passphrase this vault was created with. Set the original passphrase and restart.`;
  }

  async create(): Promise<CreatedKey> {
    if (!this.passphrase) throw new KeySourceUnavailableError(`${this.envVarName} is not set.`);
    if ([...this.passphrase].length < MIN_PASSPHRASE_LENGTH) {
      throw new VaultKeyError(`${this.envVarName} is too short to protect your secrets; use at least ${MIN_PASSPHRASE_LENGTH} characters.`);
    }
    const kdf = newScryptParams(this.cost);
    return { key: await deriveKeyFromPassphrase(this.passphrase, kdf), kdf };
  }

  async load(_ctx: KeySourceContext, stored: { kdf?: ScryptParams }): Promise<Buffer> {
    if (!this.passphrase) {
      throw new VaultKeyError(`This vault is locked with a passphrase. Set ${this.envVarName} to that passphrase and restart RunHQ.`);
    }
    if (!stored.kdf) throw new VaultKeyError('vault.json says the key comes from a passphrase but has no scrypt parameters; the file is corrupt.');
    return deriveKeyFromPassphrase(this.passphrase, stored.kdf);
  }
}

// ── Key file ─────────────────────────────────────────────────────────────────

export const MASTER_KEY_FILE = 'master.key';

export class KeyFileKeySource implements KeySource {
  readonly id = 'key-file' as const;
  readonly label = `the key file`;
  readonly mismatchHint = 'master.key was replaced. Restore the original master.key from a backup.';

  async create(ctx: KeySourceContext): Promise<CreatedKey> {
    ensurePrivateDir(ctx.secretsDir);
    const path = join(ctx.secretsDir, MASTER_KEY_FILE);
    // A key file without a vault.json is what a crash between these two writes
    // leaves behind. SecretKeyProvider only creates a vault when no encrypted
    // scope exists, so nothing can be encrypted under that key yet: adopting it
    // is safe, and minting a second one would race any other creator.
    const existing = readPrivateFile(path);
    if (existing) {
      assertMasterKey(existing, path);
      return { key: existing };
    }
    const key = randomBytes(MASTER_KEY_BYTES);
    if (createPrivateFileExclusive(path, key)) return { key };
    return { key: await this.load(ctx) }; // lost a creation race: use the winner's key
  }

  async load(ctx: KeySourceContext): Promise<Buffer> {
    ensurePrivateDir(ctx.secretsDir);
    const path = join(ctx.secretsDir, MASTER_KEY_FILE);
    const key = readPrivateFile(path);
    if (!key) {
      throw new VaultKeyError(
        `The vault key file ${path} is missing. Restore it from a backup; without it the encrypted secrets in ${ctx.secretsDir} cannot be read.`,
      );
    }
    assertMasterKey(key, path);
    return key;
  }
}

// ── Default order ────────────────────────────────────────────────────────────

export const PASSPHRASE_ENV_VAR = 'RUNHQ_SECRETS_PASSPHRASE';

/**
 * Every source, in creation-preference order: OS keychain → passphrase → key
 * file. All four are always present so an existing vault pinned to ANY source
 * gets that source's own actionable error when it can't be used here.
 */
export function defaultKeySources(opts: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  run: CommandRunner;
}): KeySource[] {
  return [
    new MacKeychainKeySource({ run: opts.run, platform: opts.platform }),
    new LibsecretKeySource({ run: opts.run, platform: opts.platform }),
    new PassphraseKeySource({ passphrase: opts.env[PASSPHRASE_ENV_VAR], envVarName: PASSPHRASE_ENV_VAR }),
    new KeyFileKeySource(),
  ];
}
