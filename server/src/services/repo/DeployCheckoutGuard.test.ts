import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DeployCheckoutGuard } from './DeployCheckoutGuard.js';

describe('DeployCheckoutGuard', () => {
  it('refuses a move while any deploy holds the folder, and frees it only when the last one ends', () => {
    const guard = new DeployCheckoutGuard();
    const freed = vi.fn();
    guard.onFree(freed);
    guard.acquire('run-staging', '/srv/app');
    guard.acquire('run-production', '/srv/app/'); // same checkout, spelled differently

    expect(guard.beginMove('/srv/app')).toBeNull();
    guard.release('run-staging');
    expect(freed).not.toHaveBeenCalled();
    expect(guard.inUse('/srv/app')).toBe(true);
    expect(guard.beginMove('/srv/app')).toBeNull();

    guard.release('run-production');
    expect(freed).toHaveBeenCalledTimes(1);
    expect(freed).toHaveBeenCalledWith(path.resolve('/srv/app'));
    expect(guard.inUse('/srv/app')).toBe(false);
    expect(guard.beginMove('/srv/app')).not.toBeNull();
  });

  it('release is idempotent: a run ended twice (exit, then the orphan reap) frees once', () => {
    const guard = new DeployCheckoutGuard();
    const freed = vi.fn();
    guard.onFree(freed);
    guard.acquire('r1', '/srv/app');
    guard.release('r1');
    guard.release('r1');
    expect(freed).toHaveBeenCalledTimes(1);
  });

  it('a symlinked path is the same checkout', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
    try {
      const real = path.join(root, 'real');
      fs.mkdirSync(real);
      const link = path.join(root, 'link');
      fs.symlinkSync(real, link);
      const guard = new DeployCheckoutGuard();
      guard.acquire('r1', link);
      expect(guard.inUse(real)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('whenNotMoving waits for every move under way in the folder', async () => {
    const guard = new DeployCheckoutGuard();
    const endA = guard.beginMove('/srv/app')!;
    const endB = guard.beginMove('/srv/app')!; // two projects sharing one checkout
    let settled = false;
    const waiting = guard.whenNotMoving('/srv/app').then(() => { settled = true; });

    endA();
    await Promise.resolve(); await Promise.resolve();
    expect(guard.isMoving('/srv/app')).toBe(true);
    expect(settled).toBe(false);

    endB();
    await waiting;
    expect(settled).toBe(true);
    expect(guard.isMoving('/srv/app')).toBe(false);
  });
});
