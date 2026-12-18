import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { coderRunsUnderShell } from './wireWorkflowSubsystem.js';

/**
 * Session-scoped coder liveness: `coderRunsUnderShell` must answer "is the coder
 * running *under this shell*", NOT "is any coder running anywhere". These tests
 * spawn real descendant processes and assert the scoping holds — the exact
 * property a global `pgrep -f codex` got wrong (it matched unrelated codices and
 * routed the widget-message delivery into the wrong branch).
 */
describe('coderRunsUnderShell', () => {
  const spawned: ChildProcess[] = [];
  afterEach(() => {
    for (const c of spawned.splice(0)) {
      try { c.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });

  function spawnNamed(argv0: string): ChildProcess {
    // `exec -a <name>` sets argv[0] so the child's /proc cmdline names the coder
    // without needing the real binary installed. Long sleep = stays alive.
    const child = spawn('bash', ['-c', `exec -a ${argv0} sleep 30`], { stdio: 'ignore' });
    spawned.push(child);
    return child;
  }

  const settle = () => new Promise((r) => setTimeout(r, 150));

  it('returns false when no coder runs under the shell', () => {
    // The test runner process has no codex/claude descendant.
    expect(coderRunsUnderShell(process.pid, 'codex')).toBe(false);
    expect(coderRunsUnderShell(process.pid, 'claude')).toBe(false);
  });

  it('detects a codex descendant of the given shell pid', async () => {
    spawnNamed('codex');
    await settle();
    expect(coderRunsUnderShell(process.pid, 'codex')).toBe(true);
    // …but not under an unrelated pid (pid 1 is init; our child is not its descendant tree via this test's pid)
    expect(coderRunsUnderShell(process.pid, 'claude')).toBe(false);
  });

  it('does NOT report a coder running under a DIFFERENT shell (scoping)', async () => {
    const other = spawnNamed('codex');
    await settle();
    // Querying the unrelated child's own pid as the "shell" finds no codex
    // descendant beneath IT (the codex IS that pid, not a child of it).
    expect(coderRunsUnderShell(other.pid!, 'codex')).toBe(false);
  });

  it('returns false for a non-existent pid', () => {
    expect(coderRunsUnderShell(2147483600, 'codex')).toBe(false);
  });
});
