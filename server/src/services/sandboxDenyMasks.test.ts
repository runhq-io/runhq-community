import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveDenyMasks } from './sandboxDenyMasks.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'deny-'));
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(root, '.env.local'), 'X=1');
  fs.mkdirSync(path.join(root, 'packages/web'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/web/.env'), 'Y=1');
  fs.mkdirSync(path.join(root, 'secrets'));
  fs.writeFileSync(path.join(root, 'secrets/key.pem'), 'K');
  fs.mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/pkg/.env'), 'IGNORE');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('resolveDenyMasks', () => {
  it('resolves .env globs to file masks, ignoring node_modules', () => {
    const masks = resolveDenyMasks([root], ['.env', '.env.*', '**/.env']);
    const paths = masks.map((m) => m.path).sort();
    expect(paths).toContain(path.join(root, '.env'));
    expect(paths).toContain(path.join(root, '.env.local'));
    expect(paths).toContain(path.join(root, 'packages/web/.env'));
    expect(paths).not.toContain(path.join(root, 'node_modules/pkg/.env'));
    expect(masks.every((m) => m.kind === 'file')).toBe(true);
  });

  it('classifies a directory glob as a dir mask', () => {
    const masks = resolveDenyMasks([root], ['secrets']);
    expect(masks).toEqual([{ path: path.join(root, 'secrets'), kind: 'dir' }]);
  });

  it('drops file masks nested under a masked dir', () => {
    const masks = resolveDenyMasks([root], ['secrets', 'secrets/**']);
    expect(masks).toEqual([{ path: path.join(root, 'secrets'), kind: 'dir' }]);
  });

  it('skips symlinks whose target escapes the root (unreachable in the sandbox)', () => {
    fs.symlinkSync('/etc/passwd', path.join(root, '.env.link'));
    const masks = resolveDenyMasks([root], ['.env.*']);
    expect(masks.map((m) => m.path)).not.toContain(path.join(root, '.env.link'));
    // The out-of-root target is never bound, so it contributes no mask either.
    expect(masks.map((m) => m.path)).not.toContain('/etc/passwd');
    expect(masks.map((m) => m.path)).toContain(path.join(root, '.env.local'));
  });

  it('masks the in-root target of a deny-glob symlink (else the secret leaks through the link)', () => {
    // `.env.production -> config/prod.env`: the link matches `.env.*`, its target
    // is a real file inside the bound root. Skipping the link entirely (its old
    // behavior) left `cat .env.production` readable in the strict PTY, since
    // bwrap resolves the link to the still-bound target. The mask must land on
    // the canonical in-root target so the overlay actually blinds the read.
    fs.mkdirSync(path.join(root, 'config'));
    fs.writeFileSync(path.join(root, 'config/prod.env'), 'PROD_SECRET=leak');
    fs.symlinkSync('config/prod.env', path.join(root, '.env.production'));
    const masks = resolveDenyMasks([root], ['.env.*']);
    const paths = masks.map((m) => m.path);
    // Mask the real target, not the (unmaskable) link node.
    expect(paths).toContain(path.join(root, 'config/prod.env'));
    expect(masks.find((m) => m.path === path.join(root, 'config/prod.env'))?.kind).toBe('file');
  });

  it('contributes NO mask when a deny-glob symlink escapes the root via an intermediate symlinked parent', () => {
    // `.env.production -> alias/prod.env` where `alias -> <outside>`: the leaf
    // is lexically in-root but the REAL target is outside every bound root
    // (reached through the symlinked `alias` parent). lstat only spares the
    // leaf from being followed, so a lexical walk wrongly kept `<root>/alias/
    // prod.env` — a path that doesn't exist in the sandbox mount namespace,
    // making bwrap fail the spawn. The realpath resolve maps it outside → no
    // mask; the link is already unreachable in the sandbox (alias points at an
    // unbound path), so nothing leaks.
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    fs.writeFileSync(path.join(outside, 'prod.env'), 'PROD_SECRET=leak');
    fs.symlinkSync(outside, path.join(root, 'alias'));
    fs.symlinkSync('alias/prod.env', path.join(root, '.env.production'));
    try {
      const masks = resolveDenyMasks([root], ['.env.*', '**/.env.*']);
      expect(masks.map((m) => m.path)).not.toContain(path.join(root, 'alias/prod.env'));
      expect(masks.map((m) => m.path)).not.toContain(path.join(outside, 'prod.env'));
      // No mask target lies outside the root — every emitted path stays in-root.
      const realRoot = fs.realpathSync(root);
      expect(masks.every((m) => m.path === root || m.path.startsWith(root + path.sep))).toBe(true);
      expect(masks.every((m) => !fs.realpathSync(m.path).startsWith(fs.realpathSync(outside)))).toBe(true);
      void realRoot;
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('masks the in-root target directory of a deny-glob symlink as a dir mask', () => {
    // `.env.d -> secretdir` (dir target) → tmpfs the resolved directory.
    fs.mkdirSync(path.join(root, 'secretdir'));
    fs.writeFileSync(path.join(root, 'secretdir/token'), 'T');
    fs.symlinkSync('secretdir', path.join(root, '.env.d'));
    const masks = resolveDenyMasks([root], ['.env.*']);
    const target = masks.find((m) => m.path === path.join(root, 'secretdir'));
    expect(target?.kind).toBe('dir');
  });

  it('returns nothing for a non-existent root', () => {
    expect(resolveDenyMasks(['/no/such/dir'], ['.env'])).toEqual([]);
  });

  it('resolves the .env mask when root has a trailing slash (regression)', () => {
    // A startingFolder configured with a trailing slash used to make the
    // startsWith(root + path.sep) clamp compare against a doubled separator
    // ("/root//"), causing every match to be skipped.
    const masksTrailing = resolveDenyMasks([root + path.sep], ['.env']);
    const masksNormal = resolveDenyMasks([root], ['.env']);
    expect(masksTrailing.map((m) => m.path).sort()).toEqual(masksNormal.map((m) => m.path).sort());
    expect(masksTrailing.map((m) => m.path)).toContain(path.join(root, '.env'));
  });
});
