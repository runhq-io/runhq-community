import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultRunSetup, setupShellArgv } from './previewPipeline.js';
import { cgroupsAvailable } from '../memoryScope.js';

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !pidAlive(pid);
}

describe('defaultRunSetup process-group cleanup', () => {
  let cwd: string;
  const leakedPids: number[] = [];

  afterEach(() => {
    // Safety net so a failing test doesn't leave 300s sleeps behind.
    for (const pid of leakedPids.splice(0)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('kills background descendants when the command exits successfully', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
    // The background sleep redirects its stdio so the shell's stdio closes and
    // `close` fires immediately; the shell then exits 0 leaving the sleep behind.
    const result = await defaultRunSetup('sleep 300 >/dev/null 2>&1 & echo "child=$!"', cwd);
    const pid = Number(result.output.match(/child=(\d+)/)?.[1]);
    expect(pid).toBeGreaterThan(0);
    leakedPids.push(pid);

    expect(result.ok).toBe(true);
    expect(await waitForDead(pid)).toBe(true);
  });

  it('kills background descendants when the command exits with a failure code', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
    const result = await defaultRunSetup('sleep 300 >/dev/null 2>&1 & echo "child=$!"; exit 7', cwd);
    const pid = Number(result.output.match(/child=(\d+)/)?.[1]);
    expect(pid).toBeGreaterThan(0);
    leakedPids.push(pid);

    expect(result.ok).toBe(false);
    expect(await waitForDead(pid)).toBe(true);
  });
});

describe('setupShellArgv', () => {
  it('is the historical login shell when there is no scope to join', () => {
    expect(setupShellArgv(null, 'npm ci')).toEqual(['-lc', 'npm ci']);
  });

  it('enrols in a NON-login outer shell, because -lc runs profiles first', () => {
    // Verified, not assumed: `bash -lc` sources /etc/profile and the user's
    // login profile BEFORE the -c string, so an enrol line at the top of that
    // string still leaves every profile script unconfined. `bash -c` reads no
    // startup files, so enrolling there genuinely precedes everything.
    const [flag, script] = setupShellArgv('/sys/fs/cgroup/memory/runhq/s/cgroup.procs', 'npm ci');
    expect(flag).toBe('-c');
    const [first, ...rest] = script.split('\n');
    expect(first).toContain('"$$"');
    expect(first).toContain("'/sys/fs/cgroup/memory/runhq/s/cgroup.procs'");
    expect(first).toMatch(/\|\| true$/);
    // …and only THEN the login shell, exec'd so the pid (and the process-group
    // kill in `settle`) still points at the same process.
    expect(rest.join('\n')).toBe("exec /bin/bash -lc 'npm ci'");
  });

  it('quotes a hostile scope path', () => {
    const [, script] = setupShellArgv("/tmp/x'; rm -rf /; echo '", 'npm ci');
    expect(script.split('\n')[0]).toContain(`'/tmp/x'\\''; rm -rf /; echo '\\'''`);
  });

  it('quotes a hostile command so it cannot break out of the wrapper', () => {
    const [, script] = setupShellArgv('/sys/fs/cgroup/memory/runhq/s/cgroup.procs', "echo hi'; rm -rf /tmp/nope; echo '");
    expect(script).toContain(`exec /bin/bash -lc 'echo hi'\\''; rm -rf /tmp/nope; echo '\\'''`);
  });
});

/**
 * The regression these cover: an install/build step that eats
 * the whole box takes the workspace offline. Confined, the kernel kills the
 * command and the run reports why.
 */
describe('defaultRunSetup memory confinement', () => {
  let cwd: string;
  const writableCgroups = (() => {
    if (!cgroupsAvailable()) return false;
    try {
      const probe = '/sys/fs/cgroup/memory/runhq-write-probe-pipeline';
      fs.mkdirSync(probe, { recursive: true });
      fs.rmdirSync(probe);
      return true;
    } catch {
      return false;
    }
  })();

  afterEach(() => {
    delete process.env.RUNHQ_PREVIEW_SETUP_MEMORY_MB;
    if (cwd) fs.rmSync(cwd, { recursive: true, force: true });
  });

  it.skipIf(!writableCgroups)('runs the setup command inside a runhq memory scope', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
    const result = await defaultRunSetup('cat /proc/self/cgroup', cwd);

    expect(result.ok).toBe(true);
    expect(result.output).toContain('/runhq/preview-setup-');
  });

  it.skipIf(!writableCgroups)(
    'kills a runaway command at the limit instead of the machine, and says so',
    async () => {
      cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
      process.env.RUNHQ_PREVIEW_SETUP_MEMORY_MB = '256';
      // Allocate far past the 256 MB budget, touching every page so the charge
      // is real. Unconfined this would grow until the whole box thrashed.
      const result = await defaultRunSetup(
        `node -e "const a=[];for(;;){a.push(Buffer.alloc(32*1024*1024).fill(1));}"`,
        cwd,
      );

      expect(result.ok).toBe(false);
      expect(result.output).toContain('memory budget');
      expect(result.output).toContain('256 MB');
    },
    30_000,
  );

  it.skipIf(!writableCgroups)('removes the scope it created', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
    // Ask the run itself which scope it was in, so this asserts against the
    // real name rather than a pattern that could silently match nothing.
    const result = await defaultRunSetup('cat /proc/self/cgroup', cwd);
    const scopeName = result.output.match(/\/runhq\/(preview-setup-[\w-]+)/)?.[1];
    expect(scopeName).toBeDefined();

    await new Promise((r) => setTimeout(r, 1500));
    expect(fs.existsSync(`/sys/fs/cgroup/memory/runhq/${scopeName}`)).toBe(false);
  });

  it.skipIf(!writableCgroups)('gives each run its own scope', async () => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-pipeline-'));
    const a = await defaultRunSetup('cat /proc/self/cgroup', cwd);
    const b = await defaultRunSetup('cat /proc/self/cgroup', cwd);
    const nameOf = (out: string) => out.match(/\/runhq\/(preview-setup-[\w-]+)/)?.[1];

    expect(nameOf(a.output)).toBeDefined();
    expect(nameOf(a.output)).not.toBe(nameOf(b.output));
  });
});
