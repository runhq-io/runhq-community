import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CliLockTimeoutError, credentialLocks, globalConfigLock, withCliLocks } from './cliLocks.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-locks-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('cliLocks', () => {
  it('names the locks Claude Code takes', () => {
    const configDir = path.join(dir, '.claude');
    fs.mkdirSync(configDir);
    expect(credentialLocks(configDir).map((l) => l.path)).toEqual([
      path.join(configDir, '.oauth_refresh.lock'),
      `${fs.realpathSync(configDir)}.lock`,
    ]);
    expect(globalConfigLock(path.join(dir, '.claude.json')).path).toBe(path.join(dir, '.claude.json.lock'));
  });

  it('holds the lock directories while the work runs and removes them after', async () => {
    const locks = [{ path: path.join(dir, 'a.lock'), staleMs: 60_000 }, { path: path.join(dir, 'b.lock'), staleMs: 60_000 }];
    const seen = await withCliLocks(locks, () => locks.map((l) => fs.existsSync(l.path)));
    expect(seen).toEqual([true, true]);
    expect(locks.map((l) => fs.existsSync(l.path))).toEqual([false, false]);
  });

  it('releases on failure too', async () => {
    const lock = { path: path.join(dir, 'a.lock'), staleMs: 60_000 };
    await expect(withCliLocks([lock], () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(fs.existsSync(lock.path)).toBe(false);
  });

  it('waits for a live holder, then takes the lock', async () => {
    const lock = { path: path.join(dir, 'a.lock'), staleMs: 60_000 };
    fs.mkdirSync(lock.path);
    let slept = 0;
    const result = await withCliLocks([lock], () => 'done', {
      sleep: async () => {
        slept++;
        if (slept === 2) fs.rmSync(lock.path, { recursive: true }); // the CLI finished its refresh
      },
    });
    expect(result).toBe('done');
    expect(slept).toBe(2);
  });

  it('takes over a lock abandoned past its stale window', async () => {
    const lock = { path: path.join(dir, 'a.lock'), staleMs: 60_000 };
    fs.mkdirSync(lock.path);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock.path, old, old);
    await expect(withCliLocks([lock], () => 'taken', { sleep: async () => { throw new Error('should not wait'); } })).resolves.toBe('taken');
  });

  it('gives up on a lock held past the timeout', async () => {
    const lock = { path: path.join(dir, 'a.lock'), staleMs: 60_000 };
    fs.mkdirSync(lock.path);
    let clock = Date.now();
    await expect(
      withCliLocks([lock], () => 'never', { timeoutMs: 1_000, now: () => clock, sleep: async (ms) => { clock += ms; } }),
    ).rejects.toBeInstanceOf(CliLockTimeoutError);
    expect(fs.existsSync(lock.path)).toBe(true); // someone else's — left alone
  });
});
