// server/src/services/secrets/vault/SecretVault.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretVault } from './SecretVault.js';
import { SecretVaultError, VaultIntegrityError } from './errors.js';

let dataDir: string;
let key: Buffer;
let vault: SecretVault;
const scopeFile = (...segs: string[]) => join(dataDir, 'secrets', 'scopes', ...segs);

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'vault-'));
  mkdirSync(join(dataDir, 'secrets'), { mode: 0o700 });
  key = randomBytes(32);
  vault = new SecretVault(dataDir, key);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('SecretVault', () => {
  it('round-trips a scope, preserving order and exact values', () => {
    const vars = [
      { name: 'Z_LAST', value: 'z' },
      { name: 'A_FIRST', value: `quotes ' " \` $HOME \\n\nnewline\r\n` },
      { name: 'EMPTY', value: '' },
      { name: 'UNICODE', value: 'κλειδί 🔑' },
    ];
    vault.writeScope('project/tank_abc', vars);
    expect(vault.hasScope('project/tank_abc')).toBe(true);
    expect(vault.readScope('project/tank_abc')).toEqual(vars);
    // A second vault instance with the same key reads it (nothing held in memory).
    expect(new SecretVault(dataDir, key).readScope('project/tank_abc')).toEqual(vars);
  });

  it('does not store plaintext and uses a fresh IV on every write', () => {
    vault.writeScope('server', [{ name: 'TOKEN', value: 'super-secret-value' }]);
    const first = readFileSync(scopeFile('server.vault'), 'utf8');
    expect(first).not.toContain('super-secret-value');
    expect(first).not.toContain('TOKEN');
    vault.writeScope('server', [{ name: 'TOKEN', value: 'super-secret-value' }]);
    const second = readFileSync(scopeFile('server.vault'), 'utf8');
    expect(JSON.parse(first).iv).not.toEqual(JSON.parse(second).iv);
    expect(JSON.parse(first)).toMatchObject({ v: 1, alg: 'aes-256-gcm' });
  });

  it('missing scope reads as [] and hasScope is false', () => {
    expect(vault.hasScope('model-keys')).toBe(false);
    expect(vault.readScope('model-keys')).toEqual([]);
  });

  it('deleteScope removes the file', () => {
    vault.writeScope('github', [{ name: 'pat', value: 'x' }]);
    expect(vault.deleteScope('github')).toBe(true);
    expect(vault.hasScope('github')).toBe(false);
    expect(vault.deleteScope('github')).toBe(false);
  });

  it('a different key cannot read the scope', () => {
    vault.writeScope('server', [{ name: 'A', value: 'b' }]);
    expect(() => new SecretVault(dataDir, randomBytes(32)).readScope('server')).toThrow(VaultIntegrityError);
  });

  it('tampered ciphertext, tag, or IV fails authentication', () => {
    vault.writeScope('server', [{ name: 'A', value: 'bbbbbbbbbbbbbbbb' }]);
    const original = JSON.parse(readFileSync(scopeFile('server.vault'), 'utf8'));
    for (const field of ['ct', 'tag', 'iv'] as const) {
      const bytes = Buffer.from(original[field], 'base64');
      bytes[0] ^= 0x01;
      writeFileSync(scopeFile('server.vault'), JSON.stringify({ ...original, [field]: bytes.toString('base64') }));
      expect(() => vault.readScope('server'), field).toThrow(VaultIntegrityError);
    }
  });

  it('a scope file copied into another scope fails (scope bound as AAD)', () => {
    vault.writeScope('project/p1', [{ name: 'A', value: 'p1-secret' }]);
    vault.writeScope('project/p2', [{ name: 'A', value: 'p2-secret' }]);
    copyFileSync(scopeFile('project', 'p1.vault'), scopeFile('project', 'p2.vault'));
    expect(() => vault.readScope('project/p2')).toThrow(VaultIntegrityError);
  });

  it('rejects an unknown envelope version', () => {
    vault.writeScope('server', [{ name: 'A', value: 'b' }]);
    const env = JSON.parse(readFileSync(scopeFile('server.vault'), 'utf8'));
    writeFileSync(scopeFile('server.vault'), JSON.stringify({ ...env, v: 2 }));
    expect(() => vault.readScope('server')).toThrow(/unknown format version/);
  });

  it('creates scope files 0600 and scope dirs 0700, and tightens a loose scopes dir', () => {
    vault.writeScope('project/p1', [{ name: 'A', value: 'b' }]);
    expect(statSync(scopeFile('project', 'p1.vault')).mode & 0o777).toBe(0o600);
    expect(statSync(scopeFile()).mode & 0o777).toBe(0o700);
    expect(statSync(scopeFile('project')).mode & 0o777).toBe(0o700);
    chmodSync(scopeFile('project'), 0o755);
    vault.writeScope('project/p1', [{ name: 'A', value: 'c' }]);
    expect(statSync(scopeFile('project')).mode & 0o777).toBe(0o700);
  });

  it('refuses to read a scope through a symlink', () => {
    vault.writeScope('project/p1', [{ name: 'A', value: 'b' }]);
    symlinkSync(scopeFile('project', 'p1.vault'), scopeFile('project', 'p2.vault'));
    expect(() => vault.readScope('project/p2')).toThrow(/symlink/);
  });

  it.each(['', '../x', 'project/..', 'project/../../etc', '/abs', 'a//b', '.hidden', 'a/b/c/d/e', 'sp ace'])(
    'rejects scope name %j',
    (scope) => {
      expect(() => vault.writeScope(scope, [])).toThrow(SecretVaultError);
      expect(() => vault.readScope(scope)).toThrow(SecretVaultError);
    },
  );

  it('rejects duplicate names', () => {
    expect(() => vault.writeScope('server', [{ name: 'A', value: '1' }, { name: 'A', value: '2' }])).toThrow(/Duplicate/);
  });
});

describe('VaultNamedSecretStore', () => {
  it('get/set/delete/list over one scope', () => {
    const store = vault.namedStore('model-keys');
    expect(store.get('anthropic')).toBeNull();
    store.set('anthropic', 'sk-ant-1');
    store.set('openai', 'sk-oa');
    store.set('anthropic', 'sk-ant-2');
    expect(store.list()).toEqual(['anthropic', 'openai']);
    expect(store.get('anthropic')).toBe('sk-ant-2');
    expect(vault.namedStore('github').list()).toEqual([]);
    store.delete('anthropic');
    expect(store.list()).toEqual(['openai']);
    store.delete('openai');
    expect(vault.hasScope('model-keys')).toBe(false);
    expect(() => store.set('bad name', 'x')).toThrow(SecretVaultError);
    expect(() => store.set('ok', '')).toThrow(SecretVaultError);
  });
});
