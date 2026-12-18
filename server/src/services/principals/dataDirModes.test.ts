import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chownTree, ensureOwnedDir, ensureSharedTree, exposeToolDirs, mkdirWithMode, sharedDirMode, sharedFileMode, shareTree, tightenDataDir, type ModesIo } from './dataDirModes.js';

type Entry = { kind: 'dir' | 'file' | 'link'; mode: number; uid: number; gid: number; nlink?: number };

/** An in-memory tree: paths → entries; chmod/chown are recorded and applied. */
function fakeTree(entries: Record<string, Entry>) {
  const tree = new Map(Object.entries(entries));
  const chmods: [string, number][] = [];
  const chowns: [string, number, number][] = [];
  const io: ModesIo = {
    exists: (p) => tree.has(p),
    lstat: (p) => {
      const e = tree.get(p);
      if (!e) return null;
      return { isDirectory: () => e.kind === 'dir', isFile: () => e.kind === 'file', isSymbolicLink: () => e.kind === 'link', mode: e.mode | (e.kind === 'dir' ? 0o40000 : e.kind === 'file' ? 0o100000 : 0o120000), uid: e.uid, gid: e.gid, nlink: e.nlink ?? 1 };
    },
    readdir: (p) => [...tree.keys()].filter((k) => path.dirname(k) === p && k !== p).map((k) => path.basename(k)),
    chmod: (p, mode) => { chmods.push([p, mode]); tree.get(p)!.mode = mode; },
    chown: (p, uid, gid) => { chowns.push([p, uid, gid]); Object.assign(tree.get(p)!, { uid, gid }); },
    mkdir: (p, mode) => {
      if (tree.has(p)) throw Object.assign(new Error(`EEXIST: ${p}`), { code: 'EEXIST' });
      tree.set(p, { kind: 'dir', mode, uid: 0, gid: 0 });
    },
    rename: (from, to) => {
      for (const k of [...tree.keys()]) {
        if (k === from || k.startsWith(`${from}/`)) {
          tree.set(to + k.slice(from.length), tree.get(k)!);
          tree.delete(k);
        }
      }
    },
  };
  return { io, tree, chmods, chowns };
}

const d = (mode = 0o755): Entry => ({ kind: 'dir', mode, uid: 0, gid: 0 });
const f = (mode = 0o644): Entry => ({ kind: 'file', mode, uid: 0, gid: 0 });

describe('tightenDataDir', () => {
  it('closes the server’s own entries, leaves what principals must reach traversable, and guards the owner’s dotfiles', () => {
    const t = fakeTree({
      '/data': d(0o755), '/data/server.db': f(0o644), '/data/remote-browser.key': f(0o600), '/data/sessions': d(0o755),
      '/data/home': d(0o700), '/data/bin': d(0o755), '/data/coder-homes': d(0o755), '/data/tmp': d(0o1777),
      '/data/home/.claude': d(0o755), '/data/home/.claude/.credentials.json': f(0o600), '/data/home/.gitconfig': f(0o644),
      '/data/home/.pm2': d(0o755), '/data/home/my-project': d(0o755), '/data/home/worktrees': d(0o755),
      '/data/private-trees': d(0o700), '/data/principal-tmp': d(0o755),
    });
    const changed = tightenDataDir('/data', '/data/home', t.io);
    const mode = (p: string) => t.tree.get(p)!.mode;
    expect(mode('/data')).toBe(0o711);
    expect(mode('/data/server.db')).toBe(0o600);
    expect(mode('/data/sessions')).toBe(0o700);
    expect(mode('/data/bin')).toBe(0o755);
    expect(mode('/data/coder-homes')).toBe(0o755); // principals' homes live here
    // Traverse-only: a private job reaches its own tree, and every principal its private /tmp, listing nothing.
    expect(mode('/data/private-trees')).toBe(0o711);
    expect(mode('/data/principal-tmp')).toBe(0o711);
    expect(mode('/data/tmp')).toBe(0o1777);
    expect(mode('/data/home')).toBe(0o711);
    expect(mode('/data/home/.claude')).toBe(0o700);
    expect(mode('/data/home/.pm2')).toBe(0o700);
    expect(mode('/data/home/.gitconfig')).toBe(0o600);
    expect(mode('/data/home/my-project')).toBe(0o755); // projects are shared per launch, not here
    expect(mode('/data/home/worktrees')).toBe(0o755);
    expect(changed).toContain('/data/server.db');
    // Idempotent: a second pass changes nothing.
    expect(tightenDataDir('/data', '/data/home', t.io)).toEqual([]);
  });
});

describe('shareTree', () => {
  it('gives every entry the group, setgid group-rwx dirs and group-rw files, keeping exec bits and skipping symlink targets', () => {
    const t = fakeTree({
      '/p': d(0o755), '/p/.git': d(0o755), '/p/.git/HEAD': f(0o644), '/p/run.sh': f(0o755), '/p/link': { kind: 'link', mode: 0o777, uid: 0, gid: 0 },
    });
    const res = shareTree('/p', 1003, t.io);
    expect(res).toEqual({ touched: 5, complete: true });
    expect(t.tree.get('/p')!.mode).toBe(sharedDirMode(0o755));
    expect(sharedDirMode(0o755)).toBe(0o2775);
    expect(sharedFileMode(0o644)).toBe(0o664);
    expect(t.tree.get('/p/run.sh')!.mode).toBe(0o775);
    expect(t.tree.get('/p/.git/HEAD')!.gid).toBe(1003);
    expect(t.chowns.some(([p]) => p === '/p/link')).toBe(true);
    expect(t.chmods.some(([p]) => p === '/p/link')).toBe(false);
  });

  it('stops at the budget and says the walk is incomplete, so a launch is never held by a huge tree', () => {
    const entries: Record<string, Entry> = { '/p': d() };
    for (let i = 0; i < 50; i++) entries[`/p/f${i}`] = f();
    const t = fakeTree(entries);
    expect(shareTree('/p', 1003, t.io, 10)).toEqual({ touched: 10, complete: false });
  });
});

describe('ensureSharedTree (real files)', () => {
  it('shares the tree once, recorded outside it: a job deleting things in the tree cannot make root walk it again', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-tree-'));
    const markers = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-markers-'));
    fs.writeFileSync(path.join(root, 'a.txt'), 'x', { mode: 0o644 });
    fs.mkdirSync(path.join(root, 'sub'), { mode: 0o755 });
    const gid = process.getgid?.() ?? 0;
    expect(ensureSharedTree(root, gid, markers)).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual(['a.txt', 'sub']); // nothing of ours in the tree
    expect(fs.readdirSync(markers)).toHaveLength(1);
    expect(fs.statSync(path.join(root, 'a.txt')).mode & 0o060).toBe(0o060);
    expect(fs.statSync(path.join(root, 'sub')).mode & 0o2070).toBe(0o2070);
    fs.writeFileSync(path.join(root, 'b.txt'), 'y', { mode: 0o600 });
    const run = vi.fn();
    expect(ensureSharedTree(root, gid, markers, run)).toBe(true);
    expect(run).not.toHaveBeenCalled(); // recorded: never walked again
    expect(fs.statSync(path.join(root, 'b.txt')).mode & 0o777).toBe(0o600);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(markers, { recursive: true, force: true });
  });

  it('walks with GNU chgrp/chmod in physical mode (links changed themselves or skipped, never followed)', () => {
    const run = vi.fn();
    const markers = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-markers-'));
    expect(ensureSharedTree('/srv/p', 1003, markers, run)).toBe(true);
    expect(run.mock.calls).toEqual([
      ['chgrp', ['-R', '-P', '-h', '--', '1003', '/srv/p']],
      ['chmod', ['-R', 'g+rwXs', '--', '/srv/p']],
    ]);
    // A failed walk is not recorded: tried again next launch.
    const markers2 = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-markers-'));
    expect(ensureSharedTree('/srv/p', 1003, markers2, () => { throw new Error('EIO'); })).toBe(false);
    expect(fs.readdirSync(markers2)).toEqual([]);
  });
});

describe('ensureOwnedDir', () => {
  it('creates 0700 for the owner, and keeps one that is already the owner’s', () => {
    const t = fakeTree({ '/': d(0o755) });
    ensureOwnedDir('/new', 7, 7, t.io);
    expect(t.tree.get('/new')).toMatchObject({ kind: 'dir', mode: 0o700, uid: 7, gid: 7 });
    t.tree.set('/new/f', { kind: 'file', mode: 0o600, uid: 7, gid: 7 });
    ensureOwnedDir('/new', 7, 7, t.io);
    expect(t.tree.get('/new/f')).toBeDefined();
  });

  it('never adopts a directory that exists root-owned: it is set aside whole (nothing in it re-owned) and a fresh one made', () => {
    const t = fakeTree({ '/': d(0o755), '/h': d(0o755), '/h/k': { kind: 'file', mode: 0o600, uid: 0, gid: 0, nlink: 2 } });
    ensureOwnedDir('/h', 200001, 200001, t.io);
    expect(t.tree.get('/h')).toMatchObject({ mode: 0o700, uid: 200001, gid: 200001 });
    expect(t.tree.has('/h/k')).toBe(false);
    const q = [...t.tree.keys()].find((k) => k.startsWith('/.runhq-quarantine/h.') && k.endsWith('/k'))!;
    expect(t.tree.get(q)).toMatchObject({ uid: 0, gid: 0 });
    expect(t.tree.get('/.runhq-quarantine')).toMatchObject({ mode: 0o700, uid: 0 });
    // Nothing was ever chowned but the fresh directory.
    expect(t.chowns).toEqual([['/h', 200001, 200001]]);
  });

  it('sets aside a directory of another account, and a link or file in its place, the same way', () => {
    const t = fakeTree({ '/': d(0o755), '/a': { kind: 'dir', mode: 0o700, uid: 5, gid: 5 }, '/b': { kind: 'link', mode: 0o777, uid: 0, gid: 0 } });
    ensureOwnedDir('/a', 7, 7, t.io);
    ensureOwnedDir('/b', 7, 7, t.io);
    expect(t.tree.get('/a')).toMatchObject({ kind: 'dir', uid: 7 });
    expect(t.tree.get('/b')).toMatchObject({ kind: 'dir', uid: 7 });
    expect(t.chowns).toEqual([['/a', 7, 7], ['/b', 7, 7]]);
  });

  it('refuses where the parent is not root’s alone, or the quarantine is not root-only', () => {
    const open = fakeTree({ '/p': { kind: 'dir', mode: 0o1777, uid: 0, gid: 0 } });
    expect(() => ensureOwnedDir('/p/h', 7, 7, open.io)).toThrow(/closed to others/);
    const foreignQ = fakeTree({ '/': d(0o755), '/h': d(0o755), '/.runhq-quarantine': { kind: 'dir', mode: 0o700, uid: 5, gid: 5 } });
    expect(() => ensureOwnedDir('/h', 7, 7, foreignQ.io)).toThrow(/root-only/);
    expect(foreignQ.tree.get('/h')).toMatchObject({ uid: 0 });
  });
});

describe('chownTree', () => {
  it('refuses to re-own a hardlinked file whatever fs.protected_hardlinks says (a link made before the knob is a second name for root’s file)', () => {
    const linked = fakeTree({ '/h': d(0o700), '/h/x': { kind: 'file', mode: 0o600, uid: 0, gid: 0, nlink: 2 } });
    expect(() => chownTree('/h', 200001, 200001, linked.io)).toThrow(/hard link/);
    expect(linked.tree.get('/h/x')).toMatchObject({ uid: 0, gid: 0 });
  });
});

describe('exposeToolDirs (real files)', () => {
  it('opens the way from HOME to a tool dir for traversal and the dir itself for reading, nothing beside it', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
    const bin = path.join(home, '.claude', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.chmodSync(path.join(home, '.claude'), 0o700);
    fs.chmodSync(bin, 0o700);
    fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', { mode: 0o700 });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{}', { mode: 0o600 });
    exposeToolDirs(home, [bin]);
    expect(fs.statSync(path.join(home, '.claude')).mode & 0o777).toBe(0o711);
    expect(fs.statSync(bin).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(bin, 'claude')).mode & 0o777).toBe(0o744);
    expect(fs.statSync(path.join(home, '.claude', '.credentials.json')).mode & 0o777).toBe(0o600);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

describe('mkdirWithMode: isolation’s modes are never left to the umask', () => {
  it('under a coder shell’s umask 007 every directory it makes is exactly the mode asked; existing ones are untouched', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-umask-'));
    const previous = process.umask(0o007);
    try {
      fs.chmodSync(base, 0o700);
      const leaf = path.join(base, 'a', 'b', 'c');
      mkdirWithMode(leaf, 0o755);
      for (const p of [path.join(base, 'a'), path.join(base, 'a', 'b'), leaf]) expect(fs.statSync(p).mode & 0o7777).toBe(0o755);
      expect(fs.statSync(base).mode & 0o7777).toBe(0o700);
      mkdirWithMode(leaf, 0o711); // already there: left as it is
      expect(fs.statSync(leaf).mode & 0o7777).toBe(0o755);
    } finally {
      process.umask(previous);
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
