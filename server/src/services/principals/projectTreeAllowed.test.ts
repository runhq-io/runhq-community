/**
 * Which trees may be made group-shared for isolated jobs: an allowlist. A group-writable
 * `/etc` would be root for every job, so every shape that could get there is refused and left untouched.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { projectTreeAllowed, shareTree, ensureSharedTree } from './dataDirModes.js';
import { IsolationLaunchError, IsolationPolicy } from './IsolationPolicy.js';
import { PrincipalAccounts } from './PrincipalAccounts.js';
import type { IsolationHost } from './isolationHost.js';

const roots = { allowedUnder: ['/app/data/home', '/app/data/home/worktrees'], protectedPaths: ['/app/data/home', '/app/data'] };
const ok = (p: string) => projectTreeAllowed(p, roots).ok;

describe('projectTreeAllowed', () => {
  it('accepts a project folder and a worktree, strictly under a root', () => {
    expect(ok('/app/data/home/my-project')).toBe(true);
    expect(ok('/app/data/home/worktrees/ticket-1')).toBe(true);
    expect(ok('/app/data/home/a/b/c')).toBe(true);
  });

  it('refuses the filesystem root and every system prefix, whatever the roots say', () => {
    for (const p of ['/', '/etc', '/etc/profile.d', '/usr', '/usr/local/bin', '/var', '/run', '/run/runhq', '/proc', '/sys', '/dev', '/boot', '/opt', '/lib', '/lib64', '/bin', '/sbin', '/app/server', '/app/packages']) {
      expect(ok(p), p).toBe(false);
    }
    const permissive = { allowedUnder: ['/'], protectedPaths: [] };
    expect(projectTreeAllowed('/etc', permissive).ok).toBe(false);
    expect(projectTreeAllowed('/', permissive).ok).toBe(false);
  });

  it('refuses the owner’s HOME and the data dir themselves, their ancestors, and anything beside the roots', () => {
    expect(ok('/app/data/home')).toBe(false); // the projects base itself (a legacy project whose folder is HOME)
    expect(ok('/app/data/home/worktrees')).toBe(false); // a root itself
    expect(ok('/app/data')).toBe(false);
    expect(ok('/app')).toBe(false); // an ancestor of the data dir
    expect(ok('/app/data/sessions')).toBe(false); // the server's own
    expect(ok('/app/data/coder-homes/agent-1')).toBe(false);
    expect(ok('/home/other')).toBe(false);
    expect(ok('/tmp/x')).toBe(false);
  });

  it('refuses what is not a normalised absolute path (a realpath never is otherwise)', () => {
    expect(ok('app/data/home/x')).toBe(false);
    expect(ok('/app/data/home/../etc')).toBe(false);
    expect(ok('/app/data/home/x/')).toBe(false);
  });
});

describe('sharing never reaches through a symlink', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const gid = process.getgid?.() ?? 0;
  const modeOf = (p: string) => fs.lstatSync(p).mode & 0o7777;

  it('a symlink inside a project tree is re-owned as a link only; its target is untouched', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-'));
    dirs.push(base);
    const etc = path.join(base, 'stand-in-etc');
    fs.mkdirSync(etc);
    fs.writeFileSync(path.join(etc, 'passwd'), 'root:x:0:0\n');
    fs.chmodSync(path.join(etc, 'passwd'), 0o644); // the write's mode is umask-masked (a coder shell's is 007)
    fs.chmodSync(etc, 0o755);
    const project = path.join(base, 'project');
    fs.mkdirSync(project);
    fs.symlinkSync(etc, path.join(project, 'etc-link'));
    fs.symlinkSync(path.join(etc, 'passwd'), path.join(project, 'passwd-link'));
    expect(ensureSharedTree(project, gid, fs.mkdtempSync(path.join(os.tmpdir(), 'markers-')))).toBe(true);
    expect(modeOf(etc)).toBe(0o755);
    expect(modeOf(path.join(etc, 'passwd'))).toBe(0o644);
    expect(fs.lstatSync(path.join(project, 'etc-link')).isSymbolicLink()).toBe(true);
    expect(modeOf(project) & 0o2070).toBe(0o2070);
    expect(modeOf(path.join(etc, 'passwd')) & 0o2000).toBe(0); // not even the setgid bit reached it
  });

  it('shareTree with a budget leaves a symlink to a directory unexpanded (never descends into links)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-'));
    dirs.push(base);
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'f'), 'x', { mode: 0o600 });
    const project = path.join(base, 'project');
    fs.mkdirSync(project);
    fs.symlinkSync(outside, path.join(project, 'link'));
    shareTree(project, gid);
    expect(modeOf(path.join(outside, 'f'))).toBe(0o600);
  });
});

describe('IsolationPolicy.assertShareable', () => {
  const blocked: IsolationHost = { root: false, sh: '/bin/sh', setpriv: null, unshare: null, mount: null, nice: null, chown: null, tty: null, privateTmp: false, blocker: 'test host' };
  const dirs: string[] = [];
  const policies: IsolationPolicy[] = [];
  afterEach(async () => {
    for (const p of policies.splice(0)) await p.close();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function make() {
    const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-')));
    dirs.push(dataDir);
    const ownerHome = path.join(dataDir, 'home');
    fs.mkdirSync(path.join(ownerHome, 'worktrees'), { recursive: true });
    const accounts = new PrincipalAccounts(new Database(':memory:'), (a) => path.join(dataDir, 'principals', a.name), {
      runner: { run: () => ({ status: 0, stderr: '' }) }, reader: { gidOfGroup: () => 1003, hasUser: () => true },
    });
    const policy = new IsolationPolicy({
      dataDir, ownerHome, enabled: () => false, accounts, isPrivateJob: () => false, requestHandler: () => undefined, toolDirs: () => [],
      projectRoots: () => [ownerHome, path.join(ownerHome, 'worktrees')], socketRoot: path.join(dataDir, 'run'), host: blocked, systemEffects: false, log: () => undefined,
    });
    policies.push(policy);
    return { policy, dataDir, ownerHome };
  }

  it('accepts a project folder under the projects base, resolving to its git top level', () => {
    const { policy, ownerHome } = make();
    const project = path.join(ownerHome, 'proj');
    fs.mkdirSync(path.join(project, '.git'), { recursive: true });
    fs.mkdirSync(path.join(project, 'src', 'deep'), { recursive: true });
    expect(policy.assertShareable(path.join(project, 'src', 'deep'))).toBe(project);
  });

  it('refuses /, /etc, a project folder that is a symlink into a system path, HOME itself and an ancestor of the data dir', () => {
    const { policy, dataDir, ownerHome } = make();
    expect(() => policy.assertShareable('/')).toThrow(IsolationLaunchError);
    expect(() => policy.assertShareable('/etc')).toThrow(/system path/);
    const link = path.join(ownerHome, 'evil-project');
    fs.symlinkSync('/etc', link);
    expect(() => policy.assertShareable(link)).toThrow(/system path/);
    expect(() => policy.assertShareable(ownerHome)).toThrow(/itself/);
    expect(() => policy.assertShareable(dataDir)).toThrow(IsolationLaunchError);
    expect(() => policy.assertShareable(path.dirname(dataDir))).toThrow(/contains|not inside|system/);
    expect(() => policy.assertShareable(path.join(dataDir, 'sessions'))).toThrow(IsolationLaunchError);
    // /etc was never touched (its mode is the system's).
    expect(fs.statSync('/etc').mode & 0o002).toBe(0);
  });
});
