import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Tests run git against throwaway repos and assert who authored what — via
// `git -c user.name=…` or a repo's own config. Git ranks GIT_AUTHOR_* /
// GIT_COMMITTER_* env ABOVE any config, so a suite launched from a coder's
// terminal (which exports the job owner's identity — see coderJobEnv.ts) had
// every commit attributed to that owner, and terminals spawned in tests
// inherited it too. The suite's git identity must come from the tests alone.
const AMBIENT_GIT_IDENTITY = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_COMMITTER_DATE',
] as const;

for (const key of AMBIENT_GIT_IDENTITY) delete process.env[key];

// Isolate jobs keeps the boot's taint record in /run/runhq-isolation (bootTaint.ts). A test that boots the server as
// root (server.test.ts and friends) would write into the MACHINE's own record — on a live workspace box, marking its
// real boot tainted. Every test process gets its own throwaway dir instead.
const isolationRunDir = mkdtempSync(join(tmpdir(), 'runhq-isolation-run-'));
process.env.RUNHQ_ISOLATION_RUN_DIR = isolationRunDir;
process.on('exit', () => rmSync(isolationRunDir, { recursive: true, force: true }));

// The guard on that: no test may create or change the MACHINE's record (`/run/runhq-isolation`, bootTaint.ts
// DEFAULT_TAINT_DIR) — not through the server, a BootTaint, the boot-hooks runner, nor a child process launched with a
// scrubbed environment. Checked around every test file: a file during which it appeared or changed fails, by name.
import { afterAll } from 'vitest';
import { statSync } from 'node:fs';
// Overridable only to prove the guard itself (never in a normal run).
const MACHINE_TAINT_DIR = process.env.RUNHQ_TAINT_GUARD_DIR_FOR_SELFTEST || '/run/runhq-isolation';
const machineTaintStamp = (): string | null => {
  try {
    const st = statSync(MACHINE_TAINT_DIR);
    let inner = '';
    for (const f of ['baseline', 'unisolated']) {
      try {
        const fst = statSync(`${MACHINE_TAINT_DIR}/${f}`);
        inner += `${f}:${fst.ino}:${fst.mtimeMs};`;
      } catch {
        inner += `${f}:-;`;
      }
    }
    return `${st.ino}:${inner}`;
  } catch {
    return null;
  }
};
const taintBefore = machineTaintStamp();
afterAll(() => {
  const after = machineTaintStamp();
  if (after !== taintBefore) {
    throw new Error(`This test file created or changed the machine's own boot-taint record (${MACHINE_TAINT_DIR}): tests must use RUNHQ_ISOLATION_RUN_DIR (a temp dir) and never the default.`);
  }
});
