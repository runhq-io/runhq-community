// server/src/services/secrets/vault/keySources.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSpawnCommandRunner, type CommandResult, type CommandRunner } from './commandRunner.js';
import { KEYCHAIN_SERVICE, LibsecretKeySource, MacKeychainKeySource } from './keySources.js';
import { KeySourceUnavailableError, VaultKeyError } from './errors.js';

interface Call { file: string; args: readonly string[]; input?: string }

/** A fake OS key store behind the CommandRunner seam, recording every call. */
function fakeStore(behaviour: { failAdd?: boolean; corruptRead?: boolean } = {}) {
  const items = new Map<string, string>();
  const calls: Call[] = [];
  const ok = (stdout = ''): CommandResult => ({ exitCode: 0, stdout, stderr: '' });
  const fail = (stderr: string): CommandResult => ({ exitCode: 1, stdout: '', stderr });
  const run: CommandRunner = async (file, args, opts) => {
    calls.push({ file, args: [...args], input: opts.input });
    expect(opts.timeoutMs).toBeGreaterThan(0);
    // macOS `security`
    if (file === '/usr/bin/security' && args[0] === '-i') {
      if (behaviour.failAdd) return fail('User interaction is not allowed.');
      const m = /^add-generic-password -U -a (\S+) -s (\S+) -w ([0-9a-f]+)\n$/.exec(opts.input ?? '');
      if (!m) return fail('bad command');
      items.set(`${m[2]}|${m[1]}`, m[3]);
      return ok();
    }
    if (file === '/usr/bin/security' && args[0] === 'find-generic-password') {
      const v = items.get(`${args[4]}|${args[2]}`);
      if (!v) return { exitCode: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' };
      return ok(`${behaviour.corruptRead ? 'ff' + v.slice(2) : v}\n`);
    }
    if (file === '/usr/bin/security' && args[0] === 'delete-generic-password') {
      items.delete(`${args[4]}|${args[2]}`);
      return ok();
    }
    // secret-tool
    if (file === 'secret-tool' && args[0] === 'store') {
      if (behaviour.failAdd) return { exitCode: null, stdout: '', stderr: '', failure: 'timeout' };
      items.set(`${args[3]}|${args[5]}`, opts.input ?? '');
      return ok();
    }
    if (file === 'secret-tool' && args[0] === 'lookup') {
      const v = items.get(`${args[2]}|${args[4]}`);
      if (!v) return fail('');
      return ok(behaviour.corruptRead ? 'ff' + v.slice(2) : v);
    }
    if (file === 'secret-tool' && args[0] === 'clear') {
      items.delete(`${args[2]}|${args[4]}`);
      return ok();
    }
    return { exitCode: null, stdout: '', stderr: 'not found', failure: 'not-found' };
  };
  return { run, calls, items };
}

let dir: string;
const ctx = () => ({ secretsDir: dir, account: 'vault-0123456789abcdef0123456789abcdef' });
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'keysrc-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function assertKeyNeverOnArgv(calls: Call[], key: Buffer): void {
  for (const c of calls) {
    const argv = [c.file, ...c.args].join('\0');
    expect(argv).not.toContain(key.toString('hex'));
    expect(argv).not.toContain(key.toString('base64'));
  }
}

describe('MacKeychainKeySource', () => {
  it('stores the key via `security -i` on stdin, reads it back, and never puts it on argv', async () => {
    const fake = fakeStore();
    const src = new MacKeychainKeySource({ run: fake.run, platform: 'darwin' });
    const { key } = await src.create(ctx());
    expect(key).toHaveLength(32);
    expect(fake.calls[0]).toMatchObject({ file: '/usr/bin/security', args: ['-i'] });
    expect(fake.calls[0].input).toContain(key.toString('hex'));
    expect(fake.calls[1].args).toEqual(['find-generic-password', '-a', ctx().account, '-s', KEYCHAIN_SERVICE, '-w']);
    assertKeyNeverOnArgv(fake.calls, key);
    expect((await src.load(ctx())).equals(key)).toBe(true);
  });

  it('is unavailable off macOS without running anything', async () => {
    const fake = fakeStore();
    await expect(new MacKeychainKeySource({ run: fake.run, platform: 'linux' }).create(ctx())).rejects.toBeInstanceOf(KeySourceUnavailableError);
    expect(fake.calls).toHaveLength(0);
  });

  it('is unavailable when the keychain refuses the item', async () => {
    const fake = fakeStore({ failAdd: true });
    await expect(new MacKeychainKeySource({ run: fake.run, platform: 'darwin' }).create(ctx())).rejects.toBeInstanceOf(KeySourceUnavailableError);
  });

  it('a round-trip mismatch is unavailable, and the stray item is removed', async () => {
    const fake = fakeStore({ corruptRead: true });
    await expect(new MacKeychainKeySource({ run: fake.run, platform: 'darwin' }).create(ctx())).rejects.toBeInstanceOf(KeySourceUnavailableError);
    expect(fake.items.size).toBe(0);
  });

  it('load of a missing item fails loudly (VaultKeyError, not unavailable)', async () => {
    const fake = fakeStore();
    await expect(new MacKeychainKeySource({ run: fake.run, platform: 'darwin' }).load(ctx())).rejects.toBeInstanceOf(VaultKeyError);
  });
});

describe('LibsecretKeySource', () => {
  it('stores the key on stdin, verifies with lookup, and never puts it on argv', async () => {
    const fake = fakeStore();
    const src = new LibsecretKeySource({ run: fake.run, platform: 'linux' });
    const { key } = await src.create(ctx());
    expect(fake.calls[0].file).toBe('secret-tool');
    expect(fake.calls[0].args.slice(0, 1)).toEqual(['store']);
    expect(fake.calls[0].args.slice(2)).toEqual(['service', KEYCHAIN_SERVICE, 'account', ctx().account]);
    expect(fake.calls[0].input).toBe(key.toString('hex'));
    expect(fake.calls[1].args).toEqual(['lookup', 'service', KEYCHAIN_SERVICE, 'account', ctx().account]);
    assertKeyNeverOnArgv(fake.calls, key);
    expect((await src.load(ctx())).equals(key)).toBe(true);
  });

  it('a hung D-Bus (timeout) or missing binary is unavailable', async () => {
    await expect(new LibsecretKeySource({ run: fakeStore({ failAdd: true }).run, platform: 'linux' }).create(ctx()))
      .rejects.toBeInstanceOf(KeySourceUnavailableError);
    const missing: CommandRunner = async () => ({ exitCode: null, stdout: '', stderr: '', failure: 'not-found' });
    await expect(new LibsecretKeySource({ run: missing, platform: 'linux' }).create(ctx())).rejects.toThrow(/not installed/);
  });

  it('a round-trip mismatch is unavailable, and the stray item is cleared', async () => {
    const fake = fakeStore({ corruptRead: true });
    await expect(new LibsecretKeySource({ run: fake.run, platform: 'linux' }).create(ctx())).rejects.toBeInstanceOf(KeySourceUnavailableError);
    expect(fake.items.size).toBe(0);
  });

  it('rejects an account name that is not a safe token', async () => {
    const fake = fakeStore();
    await expect(new LibsecretKeySource({ run: fake.run, platform: 'linux' }).create({ secretsDir: dir, account: 'a b; rm -rf' }))
      .rejects.toThrow(/Invalid keychain account/);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('createSpawnCommandRunner', () => {
  const run = createSpawnCommandRunner(process.env);

  it('passes argv verbatim — no shell expansion', async () => {
    const r = await run('/bin/echo', ['$(echo pwned)', '`id`', '*', '; true'], { timeoutMs: 5_000 });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('$(echo pwned) `id` * ; true\n');
  });

  it('feeds stdin and reports not-found / timeout', async () => {
    expect((await run('/bin/cat', [], { input: 'from-stdin', timeoutMs: 5_000 })).stdout).toBe('from-stdin');
    expect((await run('/nonexistent/binary', [], { timeoutMs: 5_000 })).failure).toBe('not-found');
    expect((await run('/bin/sleep', ['5'], { timeoutMs: 100 })).failure).toBe('timeout');
  });
});

// ── Opt-in live test against a real Secret Service ───────────────────────────
// Runs only when `secret-tool` is installed AND a session keyring answers a
// store/lookup round-trip; otherwise skips cleanly (headless CI, containers).
function liveLibsecretUsable(): boolean {
  try {
    execFileSync('secret-tool', ['--version'], { stdio: 'ignore', timeout: 3_000 });
  } catch {
    return false;
  }
  const probe = ['service', 'io.runhq.community.secrets.test-probe', 'account', randomBytes(8).toString('hex')];
  try {
    execFileSync('secret-tool', ['store', '--label=RunHQ probe', ...probe], { input: 'probe', timeout: 5_000, stdio: ['pipe', 'ignore', 'ignore'] });
    const ok = execFileSync('secret-tool', ['lookup', ...probe], { timeout: 5_000, encoding: 'utf8' }) === 'probe';
    execFileSync('secret-tool', ['clear', ...probe], { timeout: 5_000, stdio: 'ignore' });
    return ok;
  } catch {
    return false;
  }
}

describe.skipIf(!liveLibsecretUsable())('LibsecretKeySource (live Secret Service)', () => {
  it('stores and reloads a real key', async () => {
    const run = createSpawnCommandRunner(process.env);
    const service = 'io.runhq.community.secrets.test';
    const src = new LibsecretKeySource({ run, platform: process.platform, service });
    const live = { secretsDir: dir, account: `vault-${randomBytes(16).toString('hex')}` };
    try {
      const { key } = await src.create(live);
      expect((await src.load(live)).equals(key)).toBe(true);
    } finally {
      await run('secret-tool', ['clear', 'service', service, 'account', live.account], { timeoutMs: 5_000 });
    }
  });
});
