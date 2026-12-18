import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TerminalSessionManager, type TerminalInputWait } from './TerminalSessionManager.js';

/**
 * A one-shot command that stops to ask a question is reported as waiting for
 * input — through the real probe, on a real PTY — and stops being reported
 * once it is answered. A session that did not ask to be watched never is.
 */

const linux = process.platform === 'linux';
const managers: TerminalSessionManager[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const m of managers.splice(0)) m.closeAll();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeManager() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsm-inputwait-'));
  dirs.push(dataDir);
  const mgr = new TerminalSessionManager({ defaultCwd: process.cwd(), shell: '/bin/bash', dataDir, stateProbeIntervalMs: 100, inputWaitProbeIntervalMs: 100, claudeHomeDir: dataDir });
  managers.push(mgr);
  const waits: Array<{ sessionId: string; wait: TerminalInputWait | null }> = [];
  mgr.on('input-wait', (sessionId: string, wait: TerminalInputWait | null) => waits.push({ sessionId, wait }));
  return { mgr, waits };
}

async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe.skipIf(!linux)('TerminalSessionManager input waits', () => {
  it('reports a watched command waiting on a question, with the question, until it is answered', async () => {
    const { mgr, waits } = makeManager();
    const id = mgr.createSession('deploy-p1', {
      command: 'echo "About to apply 1 migration"; read -p "Ok to proceed? (Y/n) " a; echo "applied ($a)"; sleep 5',
      watchForInput: true,
    });

    await until(() => waits.some((w) => w.wait !== null), 'the wait');
    const wait = waits.find((w) => w.wait !== null)!;
    expect(wait.sessionId).toBe(id);
    expect(wait.wait).toMatchObject({ prompt: 'Ok to proceed? (Y/n)', process: 'bash' });
    expect(mgr.getState(id)?.waitingForInput).toMatchObject({ prompt: 'Ok to proceed? (Y/n)' });

    mgr.write(id, 'Y\r');
    await until(() => waits[waits.length - 1].wait === null, 'the wait to clear');
    expect(mgr.getState(id)?.waitingForInput).toBeNull();
    // Answered once, announced once each way.
    expect(waits.map((w) => w.wait === null)).toEqual([false, true]);
  });

  it('ends the wait when the command exits while still waiting', async () => {
    const { mgr, waits } = makeManager();
    mgr.createSession('deploy-p1', { command: 'read -t 2 -p "Continue? " a', watchForInput: true });
    await until(() => waits.length >= 2, 'the wait and its end');
    expect(waits.map((w) => w.wait === null)).toEqual([false, true]);
  });

  // Output right after a resize is not "work" to the activity monitor, but it
  // is still output: a command streaming while something reads the terminal
  // has not gone quiet, whoever resized its window.
  it('does not mistake output right after a resize for silence', async () => {
    const { mgr, waits } = makeManager();
    const id = mgr.createSession('deploy-p1', {
      command: '(for i in $(seq 1 40); do echo tick $i; sleep 0.2; done) & read -p "Q? " a',
      watchForInput: true,
    });
    for (let i = 0; i < 12; i++) {
      mgr.resize(id, 100 + (i % 2), 30);
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(waits).toEqual([]);
  });

  it('does not report a command that is merely quiet', async () => {
    const { mgr, waits } = makeManager();
    const id = mgr.createSession('deploy-p1', { command: 'echo uploading; sleep 5', watchForInput: true });
    await new Promise((r) => setTimeout(r, 2_500));
    expect(waits).toEqual([]);
    expect(mgr.getState(id)?.waitingForInput).toBeNull();
  });

  it('does not watch a session that did not ask to be', async () => {
    const { mgr, waits } = makeManager();
    const id = mgr.createSession('agent-1', { command: 'read -p "Name? " n' });
    await new Promise((r) => setTimeout(r, 2_500));
    expect(waits).toEqual([]);
    expect(mgr.getState(id)?.waitingForInput).toBeNull();
  });
});
