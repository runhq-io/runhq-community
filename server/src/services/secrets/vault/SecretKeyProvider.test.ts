// server/src/services/secrets/vault/SecretKeyProvider.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretKeyProvider, type VaultMetadata } from './SecretKeyProvider.js';
import { KeyFileKeySource, PassphraseKeySource, type KeySource, type KeySourceContext } from './keySources.js';
import { KeySourceUnavailableError, SecretVaultError, VaultKeyError } from './errors.js';
import { SecretVault } from './SecretVault.js';
import { computeKeyCheck } from './vaultCrypto.js';

/** Fast-but-valid scrypt cost for tests (the floor the vault accepts). */
const TEST_COST = { N: 2 ** 15, r: 8, p: 1 };
const passphrase = (p: string | undefined) => new PassphraseKeySource({ passphrase: p, envVarName: 'RUNHQ_SECRETS_PASSPHRASE', cost: TEST_COST });

/** An in-memory "OS keychain" source whose availability the test controls. */
class FakeKeychain implements KeySource {
  readonly id = 'macos-keychain' as const;
  readonly label = 'the fake keychain';
  readonly mismatchHint = 'fake mismatch';
  readonly items = new Map<string, Buffer>();
  constructor(public available: boolean) {}
  async create(ctx: KeySourceContext) {
    if (!this.available) throw new KeySourceUnavailableError('no keychain');
    const key = randomBytes(32);
    this.items.set(ctx.account, key);
    return { key };
  }
  async load(ctx: KeySourceContext) {
    const k = this.available ? this.items.get(ctx.account) : undefined;
    if (!k) throw new VaultKeyError('fake keychain locked or missing');
    return k;
  }
}

let dataDir: string;
const secretsDir = () => join(dataDir, 'secrets');
const meta = (): VaultMetadata => JSON.parse(readFileSync(join(secretsDir(), 'vault.json'), 'utf8'));
const provider = (sources: KeySource[]) => new SecretKeyProvider({ dataDir, sources });

beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'keyprov-')); });
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('SecretKeyProvider — first boot picks the first usable source', () => {
  it('prefers the keychain when available', async () => {
    const kc = new FakeKeychain(true);
    const r = await provider([kc, passphrase('a long enough passphrase'), new KeyFileKeySource()]).resolve();
    expect(r.created).toBe(true);
    expect(meta().keySource).toBe('macos-keychain');
    expect(kc.items.get(`vault-${meta().installId}`)!.equals(r.masterKey)).toBe(true);
    expect(meta().keyCheck).toBe(computeKeyCheck(r.masterKey));
  });

  it('falls to the passphrase without a keychain, storing salt+params but not the key', async () => {
    const r = await provider([new FakeKeychain(false), passphrase('a long enough passphrase'), new KeyFileKeySource()]).resolve();
    const m = meta();
    expect(m.keySource).toBe('passphrase');
    expect(Buffer.from(m.kdf!.salt, 'base64').length).toBeGreaterThanOrEqual(16);
    expect(m.kdf).toMatchObject(TEST_COST);
    const raw = readFileSync(join(secretsDir(), 'vault.json'), 'utf8');
    expect(raw).not.toContain(r.masterKey.toString('hex'));
    expect(raw).not.toContain(r.masterKey.toString('base64'));
  });

  it('falls to a 0600 key file in a 0700 dir when nothing else is usable', async () => {
    const r = await provider([new FakeKeychain(false), passphrase(undefined), new KeyFileKeySource()]).resolve();
    expect(meta().keySource).toBe('key-file');
    const keyPath = join(secretsDir(), 'master.key');
    expect(readFileSync(keyPath).equals(r.masterKey)).toBe(true);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(secretsDir()).mode & 0o777).toBe(0o700);
    expect(statSync(join(secretsDir(), 'vault.json')).mode & 0o777).toBe(0o600);
  });

  it('tightens an existing, looser secrets dir to 0700', async () => {
    mkdirSync(secretsDir(), { mode: 0o755 });
    chmodSync(secretsDir(), 0o755);
    await provider([new KeyFileKeySource()]).resolve();
    expect(statSync(secretsDir()).mode & 0o777).toBe(0o700);
  });

  it('refuses a symlinked key file', async () => {
    mkdirSync(secretsDir(), { mode: 0o700 });
    writeFileSync(join(dataDir, 'elsewhere.key'), randomBytes(32));
    symlinkSync(join(dataDir, 'elsewhere.key'), join(secretsDir(), 'master.key'));
    await expect(provider([new KeyFileKeySource()]).resolve()).rejects.toThrow(/symlink/);
  });

  it('rejects a too-short passphrase loudly instead of skipping it', async () => {
    await expect(provider([passphrase('short'), new KeyFileKeySource()]).resolve()).rejects.toBeInstanceOf(VaultKeyError);
  });

  it('fails when no source is usable', async () => {
    await expect(provider([new FakeKeychain(false), passphrase(undefined)]).resolve()).rejects.toThrow(/No place to keep the secrets key/);
  });
});

describe('SecretKeyProvider — later boots use the pinned source', () => {
  it('reloads the same key from the key file', async () => {
    const first = await provider([new KeyFileKeySource()]).resolve();
    const again = await provider([new FakeKeychain(true), new KeyFileKeySource()]).resolve();
    expect(again.created).toBe(false);
    expect(again.masterKey.equals(first.masterKey)).toBe(true);
    // A keychain becoming available later must NOT move the vault.
    expect(meta().keySource).toBe('key-file');
  });

  it('pinned keychain unavailable → fails loudly, never mints a new key', async () => {
    const kc = new FakeKeychain(true);
    await provider([kc, new KeyFileKeySource()]).resolve();
    const before = readFileSync(join(secretsDir(), 'vault.json'), 'utf8');
    kc.available = false;
    await expect(provider([kc, new KeyFileKeySource()]).resolve()).rejects.toBeInstanceOf(VaultKeyError);
    expect(readFileSync(join(secretsDir(), 'vault.json'), 'utf8')).toBe(before);
    expect(() => statSync(join(secretsDir(), 'master.key'))).toThrow();
  });

  it('a replaced key file fails the key-check', async () => {
    await provider([new KeyFileKeySource()]).resolve();
    const keyPath = join(secretsDir(), 'master.key');
    unlinkSync(keyPath);
    writeFileSync(keyPath, randomBytes(32), { mode: 0o600 });
    await expect(provider([new KeyFileKeySource()]).resolve()).rejects.toThrow(/does not unlock this vault/);
  });

  it('a deleted key file fails loudly and is not recreated', async () => {
    await provider([new KeyFileKeySource()]).resolve();
    unlinkSync(join(secretsDir(), 'master.key'));
    await expect(provider([new KeyFileKeySource()]).resolve()).rejects.toThrow(/missing/);
    expect(() => statSync(join(secretsDir(), 'master.key'))).toThrow();
  });

  it('a pinned source this build lacks fails loudly', async () => {
    await provider([new KeyFileKeySource()]).resolve();
    await expect(provider([passphrase('a long enough passphrase')]).resolve()).rejects.toThrow(/cannot use/);
  });

  it('passphrase: same passphrase → same key; wrong passphrase → key-check fails; missing → actionable error', async () => {
    const first = await provider([passphrase('correct horse battery staple')]).resolve();
    const again = await provider([passphrase('correct horse battery staple')]).resolve();
    expect(again.masterKey.equals(first.masterKey)).toBe(true);
    await expect(provider([passphrase('wrong horse battery staple')]).resolve()).rejects.toThrow(/RUNHQ_SECRETS_PASSPHRASE is not the passphrase/);
    await expect(provider([passphrase(undefined), new KeyFileKeySource()]).resolve()).rejects.toThrow(/Set RUNHQ_SECRETS_PASSPHRASE/);
  });

  it('encrypted scopes without vault.json → refuses to start over', async () => {
    const { masterKey } = await provider([new KeyFileKeySource()]).resolve();
    new SecretVault(dataDir, masterKey).writeScope('server', [{ name: 'A', value: 'b' }]);
    unlinkSync(join(secretsDir(), 'vault.json'));
    await expect(provider([new KeyFileKeySource()]).resolve()).rejects.toThrow(/will not create a new key/);
  });

  it('corrupt vault.json fails loudly', async () => {
    await provider([new KeyFileKeySource()]).resolve();
    writeFileSync(join(secretsDir(), 'vault.json'), '{"version":2}');
    await expect(provider([new KeyFileKeySource()]).resolve()).rejects.toBeInstanceOf(SecretVaultError);
  });

  it('end to end: secrets written on one boot read back on the next', async () => {
    const a = await provider([new KeyFileKeySource()]).resolve();
    new SecretVault(dataDir, a.masterKey).writeScope('github', [{ name: 'pat', value: 'ghp_x' }]);
    const b = await provider([new KeyFileKeySource()]).resolve();
    expect(new SecretVault(dataDir, b.masterKey).readScope('github')).toEqual([{ name: 'pat', value: 'ghp_x' }]);
  });
});
