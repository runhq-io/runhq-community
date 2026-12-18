/**
 * TerminalSessionManager.envSweep.test.ts
 *
 * injectEnv stages secret values in a private file under
 * `<dataDir>/terminal-env/<pid>/` and types only its PATH into the PTY. Those
 * files self-delete when the shell sources them; the startup sweep is the
 * backstop for the ones a crash left behind.
 *
 * The sweep has to thread a needle:
 *   - it MUST clear a crashed predecessor's files, including the case where the
 *     new process happens to be handed the SAME pid (otherwise the pid looks
 *     "alive" — it's us — and the secrets sit on disk forever); but
 *   - it MUST NOT delete a file some LIVE process still has a `. <file>` line
 *     queued for in a busy shell, or the source fails and the command behind it
 *     runs on with its secrets unset.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TerminalSessionManager, __resetEnvSweepLatchForTests } from './TerminalSessionManager.js';

let dataDir: string;
const ptyStub = () => ({
  onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {}, pid: 1,
}) as never;

function envDirFor(pid: number | string): string {
  return path.join(dataDir, 'terminal-env', String(pid));
}
function seed(pid: number | string, name: string): string {
  const dir = envDirFor(pid);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  fs.writeFileSync(f, 'export LEFTOVER=ghp_secret\n');
  return f;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-sweep-'));
  // Each case models a FRESH process — clear the once-per-process latch so the
  // suite doesn't depend on the order it happens to run in.
  __resetEnvSweepLatchForTests();
});
afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

describe('TerminalSessionManager — env staging sweep', () => {
  it('clears a crashed predecessor that held OUR pid (it would otherwise look alive)', () => {
    const stale = seed(process.pid, 'env-old-session-abc.sh');

    new TerminalSessionManager({ dataDir, ptySpawn: ptyStub });

    expect(fs.existsSync(stale)).toBe(false);
  });

  it('clears a dead process\'s dir', () => {
    // pid 2^22 is above Linux's default pid_max — cannot be a live process.
    const stale = seed(4_194_303, 'env-dead-xyz.sh');

    new TerminalSessionManager({ dataDir, ptySpawn: ptyStub });

    expect(fs.existsSync(stale)).toBe(false);
  });

  it('leaves a LIVE process\'s dir alone — it may have a source line queued', () => {
    // pid 1 always exists. Its file could be mid-flight for a busy shell.
    const live = seed(1, 'env-live-abc.sh');

    new TerminalSessionManager({ dataDir, ptySpawn: ptyStub });

    expect(fs.existsSync(live)).toBe(true);
  });

  it('a SECOND manager in the same process does not delete the first one\'s live files', () => {
    // The first manager sweeps our pid dir (crashed-predecessor case). After
    // that, a sibling manager's staged files are LIVE — a second manager
    // constructed later must not treat them as orphans.
    const first = new TerminalSessionManager({ dataDir, ptySpawn: ptyStub });
    expect(first).toBeDefined();

    const inFlight = seed(process.pid, 'env-inflight-def.sh');
    new TerminalSessionManager({ dataDir, ptySpawn: ptyStub });

    expect(fs.existsSync(inFlight)).toBe(true);
  });
});
