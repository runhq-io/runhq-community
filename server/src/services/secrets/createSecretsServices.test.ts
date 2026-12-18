// server/src/services/secrets/createSecretsServices.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecretsServices } from './createSecretsServices.js';
import { EnvSecretsStore, EnvSecretsError, type SecretVar } from './EnvSecretsStore.js';
import { ProjectSecretsService, NoProjectFolderError } from './ProjectSecretsService.js';
import { KeyFileKeySource } from './vault/keySources.js';
import { SecretVault } from './vault/SecretVault.js';
import { VaultMigrationError } from './vault/errors.js';
import { VaultProjectSecretsBackend } from './vault/vaultSecretsBackends.js';

let root: string;
let dataDir: string;
let folders: Record<string, string>;
const warnings: string[] = [];

function projects() {
  return {
    get: (id: string) => (id in folders ? { startingFolder: folders[id] } : null),
    list: () => Object.entries(folders).map(([id, startingFolder]) => ({ id, startingFolder })),
  };
}

const encrypted = () => createSecretsServices({
  policy: { atRest: 'encrypted' },
  dataDir,
  projects: projects(),
  keySources: [new KeyFileKeySource()],
  log: { warn: (m) => warnings.push(m) },
});

/** Every file under `dir` whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const p = join(e.parentPath, e.name);
    if (readFileSync(p).includes(needle)) hits.push(p);
  }
  return hits;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'secrets-factory-'));
  dataDir = join(root, 'data');
  mkdirSync(dataDir);
  folders = { p1: join(root, 'proj1'), p2: join(root, 'proj2') };
  for (const f of Object.values(folders)) mkdirSync(f);
  warnings.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("createSecretsServices — 'plaintext-env' (Cloud) is today's behaviour", () => {
  it('writes the project .env and <dataDir>/.env; no vault', async () => {
    const s = await createSecretsServices({ policy: { atRest: 'plaintext-env' }, dataDir, projects: projects() });
    expect(s.vault).toBeNull();
    s.projectSecretsService.replace('p1', [{ name: 'GH_TOKEN', value: 'abc' }]);
    s.serverSecretsService.replace([{ name: 'FLY', value: 'x' }]);
    expect(readFileSync(join(folders.p1, '.env'), 'utf8')).toBe('GH_TOKEN=abc\n');
    expect(readFileSync(join(dataDir, '.env'), 'utf8')).toBe('FLY=x\n');
    expect(s.projectSecretsService.readByFolder(folders.p1)).toEqual([{ name: 'GH_TOKEN', value: 'abc' }]);
    expect(existsSync(join(dataDir, 'secrets'))).toBe(false);
  });
});

describe("createSecretsServices — 'encrypted' (Community)", () => {
  it('stores project and server secrets encrypted; never writes a .env or plaintext anywhere', async () => {
    const s = await encrypted();
    expect(s.keySource).toBe('key-file');
    s.projectSecretsService.replace('p1', [{ name: 'GH_TOKEN', value: 'ghp_live_value_123' }]);
    s.serverSecretsService.replace([{ name: 'FLY_API_TOKEN', value: 'fly_live_value_456' }]);
    expect(s.projectSecretsService.read('p1')).toEqual([{ name: 'GH_TOKEN', value: 'ghp_live_value_123' }]);
    expect(s.serverSecretsService.asEnv()).toEqual({ FLY_API_TOKEN: 'fly_live_value_456' });
    expect(existsSync(join(folders.p1, '.env'))).toBe(false);
    expect(existsSync(join(dataDir, '.env'))).toBe(false);
    expect(filesContaining(root, 'ghp_live_value_123')).toEqual([]);
    expect(filesContaining(root, 'fly_live_value_456')).toEqual([]);
    // Survives a restart.
    const again = await encrypted();
    expect(again.projectSecretsService.read('p1')).toEqual([{ name: 'GH_TOKEN', value: 'ghp_live_value_123' }]);
    expect(again.projectSecretsService.read('p2')).toEqual([]);
  });

  it('keeps the public API contract: name validation and NoProjectFolderError', async () => {
    const s = await encrypted();
    expect(() => s.projectSecretsService.replace('p1', [{ name: 'lower', value: 'x' }])).toThrow(EnvSecretsError);
    expect(() => s.serverSecretsService.replace([{ name: 'A', value: '1' }, { name: 'A', value: '2' }])).toThrow(EnvSecretsError);
    expect(() => s.projectSecretsService.read('ghost')).toThrow(NoProjectFolderError);
  });

  it('readByFolder maps the folder to its project', async () => {
    const s = await encrypted();
    s.projectSecretsService.replace('p2', [{ name: 'B', value: '2' }]);
    expect(s.projectSecretsService.readByFolder(folders.p2)).toEqual([{ name: 'B', value: '2' }]);
    expect(s.projectSecretsService.readByFolder(`${folders.p2}/`)).toEqual([{ name: 'B', value: '2' }]);
    expect(s.projectSecretsService.readByFolder(join(root, 'unknown'))).toEqual([]);
  });

  it('readByFolder refuses a folder shared by two projects', async () => {
    folders.p3 = folders.p1;
    const s = await encrypted();
    expect(() => s.projectSecretsService.readByFolder(folders.p1)).toThrow(/share the folder/);
  });

  it('migrates a project .env on first read: same values, same order, plaintext removed', async () => {
    const raw = 'ZED=last\n# comment\nALPHA="multi\\nline"\nquoted=\'it has spaces $HOME\'\nEMPTY=\n';
    writeFileSync(join(folders.p1, '.env'), raw);
    const expected = new EnvSecretsStore().read(join(folders.p1, '.env'));
    expect(expected.map((v) => v.name)).toEqual(['ZED', 'ALPHA', 'quoted', 'EMPTY']);

    const s = await encrypted();
    expect(s.projectSecretsService.read('p1')).toEqual(expected);
    expect(existsSync(join(folders.p1, '.env'))).toBe(false);
    expect(s.vault!.hasScope('project/p1')).toBe(true);
    // A .env a person creates afterwards is theirs: ignored and left alone.
    writeFileSync(join(folders.p1, '.env'), 'OTHER=1\n');
    expect(s.projectSecretsService.read('p1')).toEqual(expected);
    s.projectSecretsService.replace('p1', [{ name: 'NEW', value: 'v' }]);
    expect(readFileSync(join(folders.p1, '.env'), 'utf8')).toBe('OTHER=1\n');
  });

  it('migrates via readByFolder (engine path) and via the server scope', async () => {
    writeFileSync(join(folders.p2, '.env'), 'TOKEN=t\n');
    writeFileSync(join(dataDir, '.env'), 'SRV=s\nSRV2=s2\n');
    const s = await encrypted();
    expect(s.projectSecretsService.readByFolder(folders.p2)).toEqual([{ name: 'TOKEN', value: 't' }]);
    expect(s.serverSecretsService.read()).toEqual([{ name: 'SRV', value: 's' }, { name: 'SRV2', value: 's2' }]);
    expect(existsSync(join(folders.p2, '.env'))).toBe(false);
    expect(existsSync(join(dataDir, '.env'))).toBe(false);
  });

  it('a first write supersedes and removes the plaintext .env', async () => {
    writeFileSync(join(dataDir, '.env'), 'OLD=1\n');
    const s = await encrypted();
    s.serverSecretsService.replace([{ name: 'NEW', value: '2' }]);
    expect(existsSync(join(dataDir, '.env'))).toBe(false);
    expect(s.serverSecretsService.read()).toEqual([{ name: 'NEW', value: '2' }]);
  });

  it('does not import or unlink a symlinked .env', async () => {
    writeFileSync(join(root, 'real.env'), 'A=1\n');
    symlinkSync(join(root, 'real.env'), join(folders.p1, '.env'));
    const s = await encrypted();
    expect(() => s.projectSecretsService.read('p1')).toThrow(VaultMigrationError);
    expect(readFileSync(join(root, 'real.env'), 'utf8')).toBe('A=1\n');
    expect(existsSync(join(folders.p1, '.env'))).toBe(true);
  });
});

describe('migration failure never loses the plaintext', () => {
  const plaintext = 'KEEP=me\nALSO=this\n';
  let masterKey: Buffer;
  beforeEach(() => {
    masterKey = randomBytes(32);
    mkdirSync(join(dataDir, 'secrets'), { mode: 0o700 });
    writeFileSync(join(folders.p1, '.env'), plaintext);
  });

  function serviceWith(vault: SecretVault) {
    const backend = new VaultProjectSecretsBackend(vault, projects(), new EnvSecretsStore(), { warn: (m) => warnings.push(m) });
    return new ProjectSecretsService(projects(), backend);
  }

  it('when the encrypted write fails', () => {
    class FailingVault extends SecretVault {
      override writeScope(): void { throw new Error('disk full'); }
    }
    const vault = new FailingVault(dataDir, masterKey);
    expect(() => serviceWith(vault).read('p1')).toThrow(/disk full.*left in place/);
    expect(readFileSync(join(folders.p1, '.env'), 'utf8')).toBe(plaintext);
    expect(vault.hasScope('project/p1')).toBe(false);
  });

  it('when the read-back does not match, rolling back the encrypted copy', () => {
    class CorruptingVault extends SecretVault {
      override readScope(scope: string): SecretVar[] {
        return super.readScope(scope).map((v) => ({ ...v, value: `${v.value}!` }));
      }
    }
    const vault = new CorruptingVault(dataDir, masterKey);
    expect(() => serviceWith(vault).read('p1')).toThrow(VaultMigrationError);
    expect(readFileSync(join(folders.p1, '.env'), 'utf8')).toBe(plaintext);
    expect(vault.hasScope('project/p1')).toBe(false);
    // A healthy vault then migrates cleanly.
    expect(serviceWith(new SecretVault(dataDir, masterKey)).read('p1')).toEqual([
      { name: 'KEEP', value: 'me' }, { name: 'ALSO', value: 'this' },
    ]);
    expect(existsSync(join(folders.p1, '.env'))).toBe(false);
  });
});
