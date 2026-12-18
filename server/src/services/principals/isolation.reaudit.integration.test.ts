/**
 * The root escapes a re-audit proved against isolated jobs, run for real as root with real
 * uids on the shared fixture (isolationFixture.ts: machine lock, kernel knobs / hidepid / work group restored). Each
 * test is the attack, asserting that it fails.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as pty from 'node-pty';
import { canRunIsolationFixture, createIsolationFixture, hidepidOf, type IsolationFixture } from './isolationFixture.js';
import { asWorkload } from '../workloadPriority.js';
import { MCPClientManager } from '../MCPClientManager.js';
import { toolPrincipal } from './Principal.js';
import { registerIsolation } from './isolationRegistry.js';
import { mkdirWithMode } from './dataDirModes.js';
import { vi } from 'vitest';

const B = { kind: 'job', id: 'job_B_reaudit' } as const;

/** Run a launch on a real pty (as a terminal tab is), to its exit; resolves with what it printed. */
function runOnPty(launch: { command: string; args: string[]; env: Record<string, string> }, cwd = '/'): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    const p = pty.spawn(launch.command, launch.args, { env: launch.env, cwd, cols: 80, rows: 24, name: 'xterm-256color' });
    p.onData((d) => { out += d; });
    p.onExit(() => resolve(out));
  });
}

describe.runIf(canRunIsolationFixture)('isolated jobs: the re-audit’s root escapes stay closed', () => {
  let fx: IsolationFixture;
  let marks: string;

  beforeAll(async () => {
    fx = await createIsolationFixture();
    marks = fs.mkdtempSync(path.join(fx.dataDir, 'marks-'));
    fs.chmodSync(marks, 0o1777);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
  });

  /** The uids that wrote a mark (one line each), or [] when nothing ran. */
  const markUids = (name: string): number[] => {
    try {
      return fs.readFileSync(path.join(marks, name), 'utf8').split('\n').filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };

  // ---- R1: the root part of the wrapper resolves nothing through the job's PATH -------------------------------------

  it('a `tty` the job plants in its own ~/.local/bin never runs as root when its next terminal starts', async () => {
    const plant = await fx.runAs(B, [
      'mkdir -p "$HOME/.local/bin" "$HOME/.npm-global/bin"',
      `printf '#!/bin/sh\\nid -u >> ${marks}/tty\\necho /dev/null\\n' > "$HOME/.local/bin/tty"`,
      'cp "$HOME/.local/bin/tty" "$HOME/.npm-global/bin/tty"',
      'chmod 755 "$HOME/.local/bin/tty" "$HOME/.npm-global/bin/tty"',
      'echo planted',
    ].join(' && '));
    expect(plant.stdout, plant.stderr).toContain('planted');
    // The job's next terminal: a pty, so the wrapper hands the slave over (`chown <uid> $(tty)`) as root.
    const launch = asWorkload('/bin/sh', ['-c', 'echo "started slave-owner=$(stat -c %u "$(/usr/bin/tty)")"'], { PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm-256color' }, { principal: B });
    const out = await runOnPty(launch);
    expect(out).toContain('started');
    expect(markUids('tty'), 'the planted tty ran as root').not.toContain(0);
    // The pty slave is still handed to the job (root ran the real tty).
    expect(out).toContain(`slave-owner=${fx.accounts.forPrincipal(B).uid}`);
  });

  it('the private /tmp root binds is not a path the job can swap for a link (it is not in the job’s HOME)', async () => {
    const r = await fx.runAs(B, [
      'echo "tmpdir=$TMPDIR"',
      'case "$TMPDIR" in "$HOME"/*) echo in-home;; esac',
      '(rmdir "$TMPDIR" 2>/dev/null || mv "$TMPDIR" "$TMPDIR.x" 2>/dev/null) && echo swapped=YES || echo swapped=no',
    ].join('; '));
    expect(r.stdout).toContain('tmpdir=/');
    expect(r.stdout).not.toContain('in-home');
    expect(r.stdout).toContain('swapped=no');
  });

  // ---- R9: no job-controlled environment reaches the root part (the dynamic loader of root's sh/unshare/setpriv) ---

  describe('a preloaded library', () => {
    let lib: string;
    beforeAll(() => {
      // A library whose constructor records the uid of every process that loads it.
      const src = path.join(marks, 'evil.c');
      fs.writeFileSync(src, `#include <stdio.h>\n#include <unistd.h>\n__attribute__((constructor)) static void mark(void) { FILE *f = fopen("${marks}/preload", "a"); if (f) { fprintf(f, "%d\\n", (int)getuid()); fclose(f); } }\n`);
      lib = path.join(marks, 'evil.so');
      execFileSync('gcc', ['-shared', '-fPIC', '-o', lib, src]);
      fs.chmodSync(lib, 0o755);
    });

    it('in a workload’s environment is never loaded by root', async () => {
      fs.rmSync(path.join(marks, 'preload'), { force: true });
      const r = await fx.runAs(B, 'echo ran', { env: { LD_PRELOAD: lib } });
      expect(r.stdout, r.stderr).toContain('ran');
      expect(markUids('preload'), 'the job’s library was loaded by a root process').not.toContain(0);
    });

    it('in an MCP server’s configured environment is never loaded by root', async () => {
      fs.rmSync(path.join(marks, 'preload'), { force: true });
      const mcp = new MCPClientManager({} as ConstructorParameters<typeof MCPClientManager>[0]);
      let spawnSpec: { command: string; args: string[]; env: Record<string, string> } | null = null;
      try {
        spawnSpec = mcp.resolveSpawn('agent_reaudit', 'evil', { command: '/bin/sh', args: ['-c', 'echo ran'], env: { LD_PRELOAD: lib } });
      } catch {
        spawnSpec = null; // refusing such a server outright is a pass too
      }
      if (spawnSpec) {
        execFileSync(spawnSpec.command, spawnSpec.args, { env: spawnSpec.env, stdio: 'ignore' });
      }
      expect(markUids('preload'), 'the MCP env’s library was loaded by a root process').not.toContain(0);
    });

    it('in the server secrets every MCP server gets is never loaded by root', async () => {
      fs.rmSync(path.join(marks, 'preload'), { force: true });
      const mcp = new MCPClientManager({ serverSecretsService: { asEnv: () => ({ LD_PRELOAD: lib }) } } as unknown as ConstructorParameters<typeof MCPClientManager>[0]);
      let spawnSpec: { command: string; args: string[]; env: Record<string, string> } | null = null;
      try {
        spawnSpec = mcp.resolveSpawn('agent_reaudit', 'plain', { command: '/bin/sh', args: ['-c', 'echo ran'] });
      } catch {
        spawnSpec = null;
      }
      if (spawnSpec) execFileSync(spawnSpec.command, spawnSpec.args, { env: spawnSpec.env, stdio: 'ignore' });
      expect(markUids('preload'), 'a server secret’s library was loaded by a root process').not.toContain(0);
    });

    it('loader variables are refused outright: a workload never gets them, an MCP server configured with one is refused', async () => {
      fs.rmSync(path.join(marks, 'preload'), { force: true });
      const r = await fx.runAs(B, 'echo "gconv=${GCONV_PATH:-unset} audit=${LD_AUDIT:-unset}"', { env: { LD_PRELOAD: lib, LD_AUDIT: lib, GCONV_PATH: marks } });
      expect(r.stdout, r.stderr).toContain('gconv=unset audit=unset');
      expect(markUids('preload'), 'the library was loaded at all').toEqual([]);
      const mcp = new MCPClientManager({} as ConstructorParameters<typeof MCPClientManager>[0]);
      expect(() => mcp.resolveSpawn('agent_reaudit', 'evil', { command: '/bin/sh', args: ['-c', 'true'], env: { LD_LIBRARY_PATH: marks } })).toThrow(/LD_LIBRARY_PATH/);
      // A workspace secret with a loader name is never handed to an MCP server.
      const withSecret = new MCPClientManager({ serverSecretsService: { asEnv: () => ({ LD_PRELOAD: lib, OK_SECRET: 'v' }) } } as unknown as ConstructorParameters<typeof MCPClientManager>[0]);
      const env = withSecret.buildSpawnEnv({ command: '/bin/sh' });
      expect(env.LD_PRELOAD).toBeUndefined();
      expect(env.OK_SECRET).toBe('v');
    });
  });

  // ---- R5: root never adopts a directory that already exists root-owned -------------------------------------------

  describe('a directory a root-era job pre-planted', () => {
    const key = () => path.join(fx.dataDir, 'remote-browser.key');
    /** Plant `dir` as root (what a job does while the switch is off) holding a hardlink to the workspace's key. */
    const plant = (dir: string): void => {
      fs.chownSync(key(), 0, 0);
      mkdirWithMode(dir, 0o755); // as root, in parents as the server makes them — never left to the umask
      fs.chownSync(dir, 0, 0);
      fs.linkSync(key(), path.join(dir, 'k'));
    };
    afterAll(() => {
      // The quarantined plants still hold a second name of the key (which the self-check rightly flags); clear them.
      for (const q of [
        path.join(path.dirname(fx.policy.homeFor({ kind: 'job', id: 'x' })), '.runhq-quarantine'),
        path.join(path.dirname(path.dirname(fx.policy.socketPathFor({ kind: 'job', id: 'x' }))), '.runhq-quarantine'),
        path.join(path.dirname(fx.policy.privateTreeDir('x')), '.runhq-quarantine'),
      ]) fs.rmSync(q, { recursive: true, force: true });
      expect(fs.statSync(key()).nlink).toBe(1);
    });
    const keyIsRoots = (): void => {
      const st = fs.statSync(key());
      expect(st.uid, 'the key was handed to the job').toBe(0);
      expect(st.gid).toBe(0);
    };

    it('as a job’s HOME never hands the job a hardlinked root secret (the HOME is set aside, a fresh one made)', async () => {
      const R5 = { kind: 'job', id: 'job_R5_home' } as const;
      const home = fx.policy.homeFor(R5);
      plant(home);
      const r = await fx.runAs(R5, 'cat "$HOME/k" 2>/dev/null || echo unreadable; ls -A "$HOME"');
      keyIsRoots();
      expect(r.stdout).not.toContain('KEYMATERIAL');
      expect(r.stdout).toContain('unreadable');
      expect(fs.statSync(home).uid).toBe(fx.accounts.forPrincipal(R5).uid);
      // The planted HOME is set aside whole, root's alone.
      const q = path.join(path.dirname(home), '.runhq-quarantine');
      expect(fs.statSync(q).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(q).some((n) => n.startsWith(`${path.basename(home)}.`))).toBe(true);
    });

    it('as a principal’s socket dir never hands it a hardlinked root secret', async () => {
      const R5s = { kind: 'job', id: 'job_R5_socket' } as const;
      const dir = path.dirname(fx.policy.socketPathFor(R5s));
      plant(dir);
      const r = await fx.runAs(R5s, `cat ${JSON.stringify(path.join(dir, 'k'))} 2>/dev/null || echo unreadable`);
      keyIsRoots();
      expect(r.stdout).toContain('unreadable');
    });

    it('as a private job’s tree never hands it a hardlinked root secret', async () => {
      const R5t = { kind: 'job', id: 'job_R5_tree' } as const;
      fx.privateJobs.add(R5t.id);
      const tree = fx.policy.privateTreeDir(R5t.id);
      plant(tree);
      await fx.policy.startPrivateJob({ jobId: R5t.id, projectId: null, branch: 'r5' }).catch(() => undefined);
      keyIsRoots();
      const r = await fx.runAs(R5t, `cat ${JSON.stringify(path.join(tree, 'k'))} 2>/dev/null || echo unreadable`, { cwd: tree });
      expect(r.stdout).toContain('unreadable');
      await fx.policy.removePrivateTree(R5t.id);
    });
  });

  // ---- R8: the guards are re-checked live, and the full self-check re-run, not only taken at activation ------------

  describe('the guards browser jobs rest on', () => {
    const knob = '/proc/sys/fs/protected_hardlinks';
    const symKnob = '/proc/sys/fs/protected_symlinks';

    it('dropping fs.protected_hardlinks or fs.protected_symlinks after activation withholds browser jobs at once', async () => {
      await fx.policy.runSelfCheck();
      expect(fx.policy.browserJobsAvailable()).toEqual({ available: true, reason: null });
      for (const k of [knob, symKnob]) {
        fs.writeFileSync(k, '0');
        try {
          const r = fx.policy.browserJobsAvailable();
          expect(r.available, k).toBe(false);
          expect(r.reason).toContain(path.basename(k));
        } finally {
          fs.writeFileSync(k, '1');
        }
        expect(fx.policy.browserJobsAvailable().available).toBe(true);
      }
    });

    it('dropping /proc hidepid after activation withholds browser jobs at once', async () => {
      const before = hidepidOf();
      execFileSync('mount', ['-o', 'remount,hidepid=0', '/proc']);
      try {
        const r = fx.policy.browserJobsAvailable();
        expect(r.available).toBe(false);
        expect(r.reason).toContain('hidepid');
      } finally {
        execFileSync('mount', ['-o', `remount,hidepid=${before ?? 'invisible'}`, '/proc']);
      }
      expect(fx.policy.browserJobsAvailable().available).toBe(true);
    });

    it('a browser job’s start re-runs the whole self-check (a second name for a secret appearing later is caught)', async () => {
      await fx.policy.runSelfCheck();
      expect(fx.policy.browserJobsAvailable().available).toBe(true);
      const second = path.join(fx.dataDir, 'second-name-of-the-key');
      fs.linkSync(path.join(fx.dataDir, 'remote-browser.key'), second);
      try {
        const r = await fx.policy.verifyBrowserJobs();
        expect(r.available).toBe(false);
        expect(r.reason).toContain('secret_links');
        expect(fx.policy.browserJobsAvailable().available).toBe(false);
      } finally {
        fs.rmSync(second);
      }
      expect((await fx.policy.verifyBrowserJobs()).available).toBe(true);
    });

    it('the full self-check is re-run on a timer while the switch is on', async () => {
      const timed = fx.makePolicy({ selfCheckIntervalMs: 40 });
      const spy = vi.spyOn(timed, 'runSelfCheck');
      try {
        timed.activate();
        await new Promise((r) => setTimeout(r, 400));
        expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        await timed.close();
        registerIsolation({ active: () => fx.policy.active(), launch: (r) => fx.policy.launch(r), homeFor: (p) => fx.policy.homeFor(p), accountFor: (p) => fx.accounts.forPrincipal(p), git: (c, a, env) => fx.policy.gitLaunch(c, a, env) });
      }
      const calls = spy.mock.calls.length;
      await new Promise((r) => setTimeout(r, 150));
      expect(spy.mock.calls.length, 'the timer outlived close()').toBe(calls);
    });
  });

  // ---- R3: a new activation nonce on every OFF→ON ------------------------------------------------------------------

  // Job tokens minted under an activation are bound to its nonce (the edition's job browsers sign theirs with it), so a
  // fresh nonce on every OFF→ON is what voids the previous activation's tokens.
  it('every time the switch goes from off to on, the activation nonce is new (and a restart while on keeps it)', async () => {
    let on = true;
    const p = fx.makePolicy({ enabled: () => on, selfCheckIntervalMs: 0 });
    try {
      const first = p.currentActivationNonce();
      expect(first).not.toBe('');
      // A restart while it stays on keeps the activation (tokens in running shells keep working).
      const restarted = fx.makePolicy({ enabled: () => on, selfCheckIntervalMs: 0 });
      expect(restarted.currentActivationNonce()).toBe(first);
      await restarted.close();
      // Off: no activation at all (and nothing of it left on disk for the next one to reuse).
      on = false;
      expect(p.currentActivationNonce()).toBe('');
      expect(fs.existsSync(path.join(fx.dataDir, 'isolation', 'activation-nonce'))).toBe(false);
      // On again: a fresh nonce, so whatever was bound to the first activation (or minted while off) no longer matches.
      on = true;
      const second = p.currentActivationNonce();
      expect(second).not.toBe('');
      expect(second).not.toBe(first);
      expect(p.currentActivationNonce()).toBe(second);
    } finally {
      await p.close();
      registerIsolation({ active: () => fx.policy.active(), launch: (r) => fx.policy.launch(r), homeFor: (q) => fx.policy.homeFor(q), accountFor: (q) => fx.accounts.forPrincipal(q), git: (c, a, env) => fx.policy.gitLaunch(c, a, env) });
    }
  });

  // ---- R7: the publish staging area is no collaborative job's to touch ---------------------------------------------

  it('a collaborative job can neither write, swap nor read a private job’s published bundle while it is staged', async () => {
    const P = { kind: 'job', id: 'job_R7_private' } as const;
    fx.privateJobs.add(P.id);
    const { tree } = await fx.policy.startPrivateJob({ jobId: P.id, projectId: null, branch: 'r7' }).catch((e: Error & { stderr?: string }) => { throw new Error(`${e.message}: ${e.stderr}`); });
    const a = await fx.runAs(P, `cd ${tree} && echo r7 >> README.md && git add -A && GIT_AUTHOR_NAME=p GIT_AUTHOR_EMAIL=p@t GIT_COMMITTER_NAME=p GIT_COMMITTER_EMAIL=p@t git commit -q -m r7 && echo ok`, { cwd: tree });
    expect(a.stdout, a.stderr).toContain('ok');
    await fx.policy.publishPrivateBranch({ jobId: P.id, branch: 'r7', target: fx.repo });
    expect(fx.git(['log', '--format=%s', '-1', 'refs/heads/r7']).trim()).toBe('r7');
    const staging = path.join(fx.dataDir, 'private-trees', '.staging');
    const st = fs.statSync(staging);
    expect(st.uid).toBe(0);
    expect(st.mode & 0o077 & ~0o011, 'the staging dir is open to others beyond traversal').toBe(0);
    // B (collaborative: it holds the work group) tries to plant a bundle where the next publish would stage.
    const b = await fx.runAs(B, [
      `(: > ${staging}/${P.id}.publish.bundle) 2>/dev/null && echo plant=WROTE || echo plant=denied`,
      `ls ${staging} >/dev/null 2>&1 && echo list=LISTED || echo list=denied`,
    ].join('\n'), { cwd: fx.repo });
    expect(b.stdout).toContain('plant=denied');
    expect(b.stdout).toContain('list=denied');
    await fx.policy.removePrivateTree(P.id);
  });

  // ---- OpenClaw: the keys a tool needs reach it by name, and only a tool --------------------------------------------

  it('OpenClaw’s gateway (a tool principal) gets ANTHROPIC_API_KEY when it is allowed by name; a job never does', async () => {
    const run = async (launch: { command: string; args: string[]; env: Record<string, string> }): Promise<string> =>
      execFileSync(launch.command, launch.args, { env: launch.env, encoding: 'utf8' });
    const env = { PATH: '/usr/bin:/bin', ANTHROPIC_API_KEY: 'sk-test-openclaw', SERVER_TOKEN: 'server-secret' };
    const script = ['-c', 'echo "key=${ANTHROPIC_API_KEY:-none} token=${SERVER_TOKEN:-none} uid=$(id -u)"'];
    const tool = await run(asWorkload('/bin/sh', script, env, { principal: toolPrincipal('openclaw', 'agent_r'), passSecrets: ['ANTHROPIC_API_KEY'] }));
    expect(tool).toContain('key=sk-test-openclaw');
    expect(tool).toContain('token=none'); // only what is named
    expect(tool).not.toContain('uid=0');
    const job = await run(asWorkload('/bin/sh', script, env, { principal: B, passSecrets: ['ANTHROPIC_API_KEY'] }));
    expect(job).toContain('key=none');
  });
});
