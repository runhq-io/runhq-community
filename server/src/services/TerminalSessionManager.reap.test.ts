/**
 * TerminalSessionManager — end-to-end process reaping on close.
 *
 * Regression coverage for "memory doesn't free when I close a job": closing a
 * session must kill the terminal's ENTIRE process subtree, including children
 * the agent detached from the shell (nohup/setsid/daemonized) which survive the
 * shell's SIGHUP and reparent to init.
 *
 * These tests drive the REAL path with the REAL mechanism — a genuine node-pty
 * shell, into which we launch a genuinely-detached "dev server" — then call the
 * real close() and assert the OS process is actually gone.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { TerminalSessionManager } from './TerminalSessionManager.js';
import { TerminalProcessReaper } from './TerminalProcessReaper.js';

const onLinux = (() => {
  try { return existsSync('/proc/self/environ'); } catch { return false; }
})();
// /proc-based reaping is Linux-only; skip the OS-level assertions elsewhere.
const d = onLinux ? describe : describe.skip;

const markers: string[] = [];

/**
 * Pids whose command line contains `marker`, read straight from `/proc` — the
 * same mechanism the reaper uses. Deliberately NOT `pgrep`/`pkill`: procps is
 * not guaranteed on the box (the deploy preflight host lacks it), and a missing
 * binary made every liveness probe read as "dead", hanging the tests.
 */
function pidsMatching(marker: string): number[] {
  const pids: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let cmdline: string;
    try {
      cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8');
    } catch {
      continue; // exited mid-scan
    }
    // Zombies have an empty cmdline, so a reaped-but-unwaited process is not "alive".
    if (cmdline.includes(marker)) pids.push(Number(name));
  }
  return pids;
}

function isAlive(marker: string): boolean {
  return pidsMatching(marker).length > 0;
}

async function waitUntil(pred: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

afterEach(() => {
  for (const marker of markers) {
    for (const pid of pidsMatching(marker)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
  }
  markers.length = 0;
});

// Each test waits up to 5s (waitUntil) twice; the budget must exceed that so a
// real reaping regression surfaces as a failed assertion, not a vitest timeout.
d('TerminalSessionManager end-to-end reaping', { timeout: 15_000 }, () => {
  it('kills a detached (setsid/nohup) descendant that survives the shell hangup', async () => {
    const marker = `REAP_E2E_${process.pid}_${markers.length}`;
    markers.push(marker);

    const tm = new TerminalSessionManager({
      // Real node-pty (no ptySpawn injected). Short grace so the test is quick.
      processReaper: new TerminalProcessReaper({ graceMs: 150 }),
    });
    const sessionId = tm.createSession('agent-e2e-1', { jobId: 'job-e2e-1' });

    // Launch a dev server the agent fully detached from the shell: new session
    // (setsid) + ignores SIGHUP (nohup). This is exactly what `pty.kill()` alone
    // leaves orphaned. It inherits RUNHQ_TERMINAL_ID/RUNHQ_AGENT_ID from the PTY.
    tm.write(sessionId, `nohup setsid bash -c 'exec -a ${marker} sleep 120' >/dev/null 2>&1 &\n`);

    expect(await waitUntil(() => isAlive(marker))).toBe(true);

    tm.close(sessionId);

    // The detached dev server must be reaped — not left holding memory.
    expect(await waitUntil(() => !isAlive(marker))).toBe(true);
  });

  it('reaps every terminal spawned via closeAllForAgent on job teardown', async () => {
    const marker = `REAP_E2E_AGENT_${process.pid}_${markers.length}`;
    markers.push(marker);

    const tm = new TerminalSessionManager({
      processReaper: new TerminalProcessReaper({ graceMs: 150 }),
    });
    const agentId = 'agent-e2e-2';
    const sessionId = tm.createSession(agentId, { jobId: 'job-e2e-2' });
    tm.write(sessionId, `nohup setsid bash -c 'exec -a ${marker} sleep 120' >/dev/null 2>&1 &\n`);
    expect(await waitUntil(() => isAlive(marker))).toBe(true);

    // This is the exact call the job-close teardown (ChannelTeardownService) makes.
    tm.closeAllForAgent(agentId);

    expect(await waitUntil(() => !isAlive(marker))).toBe(true);
  });

  it('does not reap another job\'s detached descendants', async () => {
    const keepMarker = `REAP_E2E_KEEP_${process.pid}_${markers.length}`;
    markers.push(keepMarker);

    const tm = new TerminalSessionManager({
      processReaper: new TerminalProcessReaper({ graceMs: 150 }),
    });
    // Two independent jobs/agents, each with its own terminal + detached server.
    const keepSession = tm.createSession('agent-keep', { jobId: 'job-keep' });
    tm.write(keepSession, `nohup setsid bash -c 'exec -a ${keepMarker} sleep 120' >/dev/null 2>&1 &\n`);
    const closeSession = tm.createSession('agent-close', { jobId: 'job-close' });

    expect(await waitUntil(() => isAlive(keepMarker))).toBe(true);

    // Closing the OTHER job's terminal must leave this job's server untouched.
    tm.close(closeSession);
    await new Promise((r) => setTimeout(r, 400)); // let any (wrong) reap fire

    expect(isAlive(keepMarker)).toBe(true);

    tm.close(keepSession); // cleanup
    expect(await waitUntil(() => !isAlive(keepMarker))).toBe(true);
  });
});
