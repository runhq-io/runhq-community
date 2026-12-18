import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { selectSandboxBackend, type SandboxHostProbes } from './backends.js';
import { COMMUNITY_CONTAINER_MARKER, detectCommunityContainerBoundary, type ContainerFs } from './containerDetection.js';
import { buildSeatbeltProfile, canonicalPath, sbplString, seatbeltInvocation } from './seatbeltProfile.js';
import type { ConfinementSpec } from './confinementSpec.js';
import { hostDenyPaths } from './hostDenyPaths.js';
import { SandboxSpawnService, SandboxUnavailableError, type ProjectSandboxState } from '../SandboxSpawnService.js';
import { SERVER_SECRETS } from '../../utils/safeEnv.js';

// ---------------------------------------------------------------------------
// Backend selection
// ---------------------------------------------------------------------------

const probes = (over: Partial<SandboxHostProbes>): SandboxHostProbes => ({
  platform: 'linux',
  bwrapMode: () => 'userns',
  seatbeltWorks: () => false,
  container: () => ({ boundary: false, inContainer: false, reason: 'not running in a container' }),
  ...over,
});

describe('selectSandboxBackend', () => {
  const community = ['bubblewrap', 'seatbelt', 'container'] as const;

  it('Linux with working bubblewrap → bubblewrap', () => {
    expect(selectSandboxBackend(community, probes({}))).toEqual({ backend: 'bubblewrap', bwrapMode: 'userns' });
  });

  it('macOS → seatbelt', () => {
    expect(selectSandboxBackend(community, probes({ platform: 'darwin', seatbeltWorks: () => true }))).toEqual({ backend: 'seatbelt' });
  });

  it('a confirmed Community container is used only when no per-run sandbox works', () => {
    const container = () => ({ boundary: true as const, runtime: 'docker' });
    expect(selectSandboxBackend(community, probes({ container }))).toMatchObject({ backend: 'bubblewrap' });
    expect(selectSandboxBackend(community, probes({ bwrapMode: () => 'none', container }))).toEqual({ backend: 'container', runtime: 'docker' });
  });

  it('Windows: none, and says why', () => {
    const r = selectSandboxBackend(community, probes({ platform: 'win32' }));
    expect(r.backend).toBeNull();
    expect(r.backend === null && r.reasons.join(' ')).toMatch(/WSL2/);
  });

  it('Cloud accepts bubblewrap only (today) — a container never stands in', () => {
    const r = selectSandboxBackend(['bubblewrap'], probes({ bwrapMode: () => 'none', container: () => ({ boundary: true, runtime: 'docker' }) }));
    expect(r.backend).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Container detection
// ---------------------------------------------------------------------------

function fakeFs(files: Record<string, { content?: string; uid?: number; mode?: number; symlink?: boolean }>): ContainerFs {
  return {
    exists: (p) => p in files,
    readFile: (p) => files[p]?.content ?? null,
    stat: (p) => (p in files ? { uid: files[p].uid ?? 0, mode: files[p].mode ?? 0o100644, isFile: !files[p].symlink, isSymlink: !!files[p].symlink } : null),
  };
}
const MARKER = { content: JSON.stringify({ edition: 'community', boundary: 'container' }) };

describe('detectCommunityContainerBoundary', () => {
  it('accepts the Community image in Docker or Podman', () => {
    expect(detectCommunityContainerBoundary(fakeFs({ '/.dockerenv': {}, [COMMUNITY_CONTAINER_MARKER]: MARKER }))).toEqual({ boundary: true, runtime: 'docker' });
    expect(detectCommunityContainerBoundary(fakeFs({ '/run/.containerenv': {}, [COMMUNITY_CONTAINER_MARKER]: MARKER }))).toEqual({ boundary: true, runtime: 'podman' });
    expect(detectCommunityContainerBoundary(fakeFs({ '/proc/1/cgroup': { content: '0::/kubepods/besteffort/pod1' }, [COMMUNITY_CONTAINER_MARKER]: MARKER })))
      .toEqual({ boundary: true, runtime: 'kubepods' });
  });

  it('a marker outside any container proves nothing', () => {
    expect(detectCommunityContainerBoundary(fakeFs({ [COMMUNITY_CONTAINER_MARKER]: MARKER }))).toMatchObject({ boundary: false, inContainer: false });
  });

  it('any other container (dev container, CI, the Cloud BYOD image) is not a boundary', () => {
    expect(detectCommunityContainerBoundary(fakeFs({ '/.dockerenv': {} }))).toMatchObject({ boundary: false, inContainer: true, reason: expect.stringContaining('not the RunHQ Community image') });
  });

  it('refuses a forgeable or wrong marker', () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...MARKER, uid: 1000 }, /not owned by root/],
      [{ ...MARKER, mode: 0o100666 }, /group\/other writable/],
      [{ ...MARKER, symlink: true }, /not a regular file/],
      [{ content: '{"edition":"cloud","boundary":"container"}' }, /does not declare/],
      [{ content: 'nope' }, /not valid JSON/],
    ];
    for (const [marker, reason] of cases) {
      expect(detectCommunityContainerBoundary(fakeFs({ '/.dockerenv': {}, [COMMUNITY_CONTAINER_MARKER]: marker as never }))).toMatchObject({ boundary: false, reason: expect.stringMatching(reason) });
    }
  });

  it('a mounted docker socket means the container controls its host: no boundary', () => {
    expect(detectCommunityContainerBoundary(fakeFs({ '/.dockerenv': {}, [COMMUNITY_CONTAINER_MARKER]: MARKER, '/var/run/docker.sock': {} })))
      .toMatchObject({ boundary: false, reason: expect.stringContaining('docker.sock') });
  });
});

// ---------------------------------------------------------------------------
// Seatbelt profile (never executed here — no macOS)
// ---------------------------------------------------------------------------

const identity = (p: string) => p;
const spec = (over: Partial<ConfinementSpec> = {}): ConfinementSpec => ({
  writable: ['/Users/o/proj'],
  readOnly: [],
  denied: ['/Users/o/.ssh', '/Users/o/.runhq'],
  reallow: [{ path: '/Users/o/.runhq/sessions/a1', mode: 'rw' }, { path: '/Users/o/.runhq/bin', mode: 'ro' }],
  immutable: [{ path: '/Users/o/proj/.git/config', scope: 'self' }, { path: '/Users/o/proj/.git/hooks', scope: 'tree' }],
  network: { mode: 'none' },
  unsetEnv: ['RUNHQ_SECRET'],
  setEnv: { HOME: '/Users/o/.runhq/coder-homes/a1' },
  cwd: '/Users/o/proj',
  ...over,
});

describe('buildSeatbeltProfile', () => {
  it('denies by default and never relies on rule order', () => {
    const p = buildSeatbeltProfile(spec(), { realpath: identity });
    expect(p.startsWith('(version 1)\n')).toBe(true);
    expect(p).toContain('(deny default)');
    expect(p).not.toMatch(/^\(deny file/m); // exclusions are require-not filters, not later denies
  });

  it('reads: everything except the denied paths; the re-allowed ones carved back', () => {
    const p = buildSeatbeltProfile(spec(), { realpath: identity });
    expect(p).toContain('(allow file-read* (require-all (require-not (subpath "/Users/o/.runhq")) (require-not (subpath "/Users/o/.ssh"))))');
    expect(p).toContain('(allow file-read* (subpath "/Users/o/.runhq/bin"))');
    expect(p).toContain('(allow file-read* (subpath "/Users/o/.runhq/sessions/a1"))');
  });

  it('writes: only writable roots and temp dirs, never a denied or immutable path', () => {
    const p = buildSeatbeltProfile(spec(), { realpath: identity });
    expect(p).toContain(
      '(allow file-write* (require-all (require-any (subpath "/Users/o/proj") (subpath "/private/tmp") (subpath "/private/var/folders")) ' +
        '(require-not (subpath "/Users/o/.runhq")) (require-not (subpath "/Users/o/.ssh")) ' +
        '(require-not (literal "/Users/o/proj/.git/config")) (require-not (subpath "/Users/o/proj/.git/hooks"))))',
    );
    expect(p).toContain('(allow file-write* (require-all (subpath "/Users/o/.runhq/sessions/a1") (require-not (literal "/Users/o/proj/.git/config")) (require-not (subpath "/Users/o/proj/.git/hooks"))))');
    expect(p).not.toContain('(subpath "/Users/o/.runhq/bin")) (require-not'); // ro re-allow is never writable
  });

  it('network: none / proxy port + socket only / host', () => {
    expect(buildSeatbeltProfile(spec(), { realpath: identity })).not.toContain('(allow network');
    const proxy = buildSeatbeltProfile(spec({ network: { mode: 'proxy', proxyUser: 'u', proxyPassword: 'p', socketPath: '/Users/o/.runhq/egress/proxy.sock', tcpPort: 43123 } }), { realpath: identity });
    expect(proxy).toContain('(allow network-outbound (remote ip "localhost:43123"))');
    expect(proxy).toContain('(allow network-outbound (remote unix-socket (path-literal "/Users/o/.runhq/egress/proxy.sock")))');
    expect(proxy).not.toContain('(allow network*)');
    expect(buildSeatbeltProfile(spec({ network: { mode: 'host' } }), { realpath: identity })).toContain('(allow network*)');
  });

  it('a re-allowed tree keeps the denied paths inside it hidden (a strict worktree\'s .env mask)', () => {
    const p = buildSeatbeltProfile(spec({ denied: ['/Users/o/proj', '/Users/o/wt/.env'], writable: [], reallow: [{ path: '/Users/o/wt', mode: 'rw' }] }), { realpath: identity });
    expect(p).toContain('(allow file-read* (require-all (subpath "/Users/o/wt") (require-not (subpath "/Users/o/wt/.env"))))');
    expect(p).toContain('(allow file-write* (require-all (subpath "/Users/o/wt") (require-not (subpath "/Users/o/wt/.env"))');
  });

  it('keychain IPC is not reachable: no blanket mach-lookup, no Security services', () => {
    const p = buildSeatbeltProfile(spec(), { realpath: identity });
    expect(p).not.toContain('(allow mach-lookup)');
    expect(p).not.toMatch(/SecurityServer|securityd/);
    expect(p).toContain('(global-name "com.apple.trustd.agent")');
  });

  it('quotes paths safely and canonicalises through the deepest existing ancestor', () => {
    expect(sbplString('/a "b"\\c')).toBe('"/a \\"b\\"\\\\c"');
    expect(() => sbplString('/a\0b')).toThrow();
    const realpath = (p: string) => {
      if (p === '/tmp') return '/private/tmp';
      if (p === '/tmp/x' || p === '/tmp/x/y') throw new Error('ENOENT');
      return p;
    };
    expect(canonicalPath('/tmp/x/y', realpath)).toBe('/private/tmp/x/y');
  });

  it('the invocation drops the server secrets and sets the env inside the sandbox, then execs in cwd', () => {
    const inv = seatbeltInvocation(spec(), 'claude', ['-p', 'hi'], { realpath: identity });
    expect(inv.command).toBe('/usr/bin/sandbox-exec');
    expect(inv.args[0]).toBe('-p');
    const rest = inv.args.slice(3);
    expect(rest).toEqual(['/usr/bin/env', '-u', 'RUNHQ_SECRET', 'HOME=/Users/o/.runhq/coder-homes/a1', '/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'runhq-sandbox', '/Users/o/proj', 'claude', '-p', 'hi']);
  });
});

// ---------------------------------------------------------------------------
// SandboxSpawnService on the Seatbelt / container backends (spec + dispatch)
// ---------------------------------------------------------------------------

describe('SandboxSpawnService — Seatbelt and container backends', () => {
  let root: string;
  let project: string;
  let worktree: string;
  let home: string;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-backends-')));
    home = path.join(root, 'home');
    project = path.join(home, 'proj');
    fs.mkdirSync(project, { recursive: true });
    spawnSync('git', ['init', '-q', '-b', 'main', project]);
    spawnSync('git', ['-C', project, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'i']);
    worktree = path.join(root, 'wt');
    spawnSync('git', ['-C', project, 'worktree', 'add', '-q', '-b', 't1', worktree]);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const state = (): ProjectSandboxState => ({ projectId: 'p', enabled: true, trusted: false, projectFolder: project, allowlist: [] });
  const svc = (backend: 'seatbelt' | 'container') =>
    new SandboxSpawnService(() => 'none', [], {
      backends: [backend],
      hostProbes: { platform: backend === 'seatbelt' ? 'darwin' : 'linux', seatbeltWorks: () => true, container: () => ({ boundary: true, runtime: 'docker' }) },
      hostDenyPaths: hostDenyPaths({ home, dataDir: path.join(home, '.runhq') }),
      projectCheckout: 'readonly',
    });

  it('only a backend that confines the agent away from the server counts as confining agents (bypass gate)', () => {
    expect(svc('seatbelt').confinesAgents()).toBe(true);
    // The container is the HOST's boundary: the agent still runs beside the
    // server's data dir, so it must not unlock the coder CLIs' bypass modes.
    expect(svc('container').confinesAgents()).toBe(false);
    expect(new SandboxSpawnService(() => 'userns', [], { backends: ['bubblewrap'] }).confinesAgents()).toBe(true);
    expect(new SandboxSpawnService(() => 'none', [], { backends: ['bubblewrap'] }).confinesAgents()).toBe(false);
  });

  it('seatbelt: the checkout read-only, the worktree and .git writable, git control files immutable, credentials denied', () => {
    const s = svc('seatbelt');
    expect(s.mode()).toBe('seatbelt');
    const c = s.confinementSpec({ state: state(), command: 'x', commandArgs: [], worktreePath: worktree, home });
    expect(c.readOnly).toEqual([project]);
    expect(c.writable).toEqual(expect.arrayContaining([worktree, path.join(project, '.git')]));
    expect(c.denied).toEqual(expect.arrayContaining([path.join(home, '.ssh'), path.join(home, '.runhq')]));
    expect(c.immutable).toEqual(expect.arrayContaining([
      { path: path.join(project, '.git'), scope: 'self' },
      { path: path.join(project, '.git', 'config'), scope: 'self' },
      { path: path.join(project, '.git', 'hooks'), scope: 'tree' },
      { path: path.join(worktree, '.git'), scope: 'self' },
    ]));
    expect(c.unsetEnv).toEqual([...SERVER_SECRETS]);
    const w = s.wrapCommand({ state: state(), command: 'claude', commandArgs: ['-p', 'hi'], worktreePath: worktree, home });
    expect(w.command).toBe('/usr/bin/sandbox-exec');
    expect(w.args.slice(-3)).toEqual(['claude', '-p', 'hi']);
  });

  it('seatbelt strict: only the worktree (and the shared .git) — the checkout is denied', () => {
    const c = svc('seatbelt').confinementSpec({ state: { ...state(), strict: true }, command: 'x', commandArgs: [], worktreePath: worktree, home });
    expect(c.denied).toContain(project);
    expect(c.reallow).toEqual(expect.arrayContaining([{ path: worktree, mode: 'rw' }, { path: path.join(project, '.git'), mode: 'rw' }]));
  });

  it('container: runs as-is minus the server secrets, but REFUSES an untrusted (strict) run', () => {
    const s = svc('container');
    expect(s.mode()).toBe('container');
    const w = s.wrapCommand({ state: state(), command: 'claude', commandArgs: ['-p'], worktreePath: worktree, home });
    expect(w.command).toBe('/usr/bin/env');
    for (const name of SERVER_SECRETS) expect(w.args).toContain(name);
    expect(w.args.slice(-2)).toEqual(['claude', '-p']);
    expect(() => s.wrapCommand({ state: { ...state(), strict: true }, command: 'x', commandArgs: [], worktreePath: worktree, home })).toThrow(SandboxUnavailableError);
  });

  it('no backend: a run that must be confined is refused, never run unconfined', () => {
    const s = new SandboxSpawnService(() => 'none', [], { backends: ['bubblewrap', 'seatbelt', 'container'], hostProbes: { platform: 'win32' } });
    expect(s.mode()).toBe('none');
    expect(() => s.wrapCommand({ state: state(), command: 'x', commandArgs: [] })).toThrow(SandboxUnavailableError);
  });
});
