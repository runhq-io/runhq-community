/**
 * Integration test for the REAL default effects of PreviewSlotService:
 * real `spawn`-based setup (defaultRunSetup), real marker write +
 * git-exclude hiding (defaultRecordSetupDone), and the real once-per-worktree
 * skip (defaultSetupAlreadyDone) — exercised against an actual git worktree.
 *
 * The unit tests inject fakes for all of these; this test injects fakes ONLY
 * for the orchestration deps (jobService, previewManager, terminalManager,
 * probe, …) so the filesystem/git/subprocess side effects are the real ones.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PreviewSlotService, type PreviewSlotServiceDeps } from './PreviewSlotService.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  }).toString();
}

/** Real main repo + linked worktree on a feature branch. Returns the worktree path. */
function makeWorktree(): { worktree: string; branch: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prprev-fx-'));
  roots.push(root);
  const main = path.join(root, 'main');
  fs.mkdirSync(main);
  git(main, 'init', '-q');
  git(main, 'config', 'user.email', 't@t');
  git(main, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(main, 'README.md'), '# x\n');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  const branch = 'feature/preview-fx';
  const worktree = path.join(root, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', branch, worktree);
  return { worktree, branch };
}

function makeDeps(
  worktree: string,
  branch: string,
  setupCommand: string,
  overrides: Partial<PreviewSlotServiceDeps> = {},
): PreviewSlotServiceDeps & { emitted: any[]; allocateCalls: number; sessionsCreated: number } {
  const emitted: any[] = [];
  const counters = { allocateCalls: 0, sessionsCreated: 0 };
  const deps: any = {
    serverId: 'srv_1',
    jobService: {
      getByGitBranch: (_s: string, b: string) =>
        b === branch ? { id: 'job_1', projectId: 'proj_1', channelId: 'chan_1', gitBranch: branch, gitWorktreePath: worktree } : null,
      setPreview: () => {},
    },
    // GitHub-style project (projectPath null → real copyEnvFiles is skipped).
    projectService: {
      get: () => ({ id: 'proj_1', projectPath: null, prPreviewStartCommand: 'true', prPreviewSetupCommand: setupCommand }),
    },
    channelService: { list: () => [] },
    previewManager: {
      allocatePort: async () => { counters.allocateCalls++; return 31999; },
      allocatePortBlock: async () => { counters.allocateCalls++; return 31999; },
      releasePort: () => {},
    },
    terminalManager: {
      createSession: () => { counters.sessionsCreated++; return `term-${counters.sessionsCreated}`; },
      write: () => {},
      close: () => {},
    },
    eventBus: { emit: (event: string, payload: any) => emitted.push({ event, payload }) },
    // Real default effects: worktreeExists, copyEnvFiles, runSetup,
    // setupAlreadyDone, recordSetupDone are NOT overridden.
    probe: async () => true, // start command isn't really run (terminalManager faked)
    sleep: async () => {},
    now: () => Date.now(),
    ...overrides,
  };
  return Object.assign(deps, { emitted, get allocateCalls() { return counters.allocateCalls; }, get sessionsCreated() { return counters.sessionsCreated; } });
}

/**
 * Wait for the slot to reach a terminal state, rather than for a fixed slice of
 * wall time.
 *
 * Everything asserted below is written by the real async pipeline — the setup
 * subprocess, the marker file, the `.git/info/exclude` line — and `start()`
 * resolves long before any of it. A fixed sleep only passes while that whole
 * chain happens to fit inside it: confining setup to a memory scope costs one
 * extra fork (~20 ms), which was enough to make a 150 ms sleep flake on a busy
 * box. `recordSetupDone` is awaited on the way to `ready` (and `fail()` is
 * terminal), so the slot's own status is the exact condition these assertions
 * depend on.
 */
async function settled(svc: PreviewSlotService, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (let i = 0; i < 50; i++) await Promise.resolve();
    const status = svc.getState('proj_1')?.status;
    if (status === 'ready' || status === 'failed') break;
    if (Date.now() > deadline) throw new Error(`preview slot never settled (status=${status ?? 'none'})`);
    await new Promise((r) => setTimeout(r, 10));
  }
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

const MARKER_REL = '.runhq/pr-preview-setup-done';

describe('PreviewSlotService real side effects (real git worktree)', () => {
  it('runs setup for real, writes the marker, and hides .runhq/ from git', async () => {
    const { worktree, branch } = makeWorktree();
    // Setup command writes a proof file we can detect.
    const deps = makeDeps(worktree, branch, 'echo ran > setup-proof.txt');
    const svc = new PreviewSlotService(deps);

    const res = await svc.start('proj_1', branch);
    expect(res.ok).toBe(true);
    await settled(svc);

    // 1. setup REALLY ran (proof file written into the worktree)
    expect(fs.existsSync(path.join(worktree, 'setup-proof.txt'))).toBe(true);
    // 2. marker written
    expect(fs.existsSync(path.join(worktree, MARKER_REL))).toBe(true);
    // 3. marker is invisible to git status (hidden via info/exclude)
    expect(git(worktree, 'status', '--porcelain')).not.toContain('.runhq');
    // 4. git confirms the marker path is ignored
    expect(git(worktree, 'check-ignore', MARKER_REL).trim()).toBe(MARKER_REL);
    // 5. reached ready
    expect(svc.getState('proj_1')).toMatchObject({ status: 'ready', port: 31999 });
  });

  it('skips setup on a second start when the marker already exists', async () => {
    const { worktree, branch } = makeWorktree();
    const deps1 = makeDeps(worktree, branch, 'echo ran > setup-proof.txt');
    const svc1 = new PreviewSlotService(deps1);
    await svc1.start('proj_1', branch);
    await settled(svc1);
    expect(fs.existsSync(path.join(worktree, 'setup-proof.txt'))).toBe(true);
    svc1.stop('proj_1');

    // Delete the proof; a re-run of setup would recreate it.
    fs.rmSync(path.join(worktree, 'setup-proof.txt'));

    const deps2 = makeDeps(worktree, branch, 'echo ran > setup-proof.txt');
    const svc2 = new PreviewSlotService(deps2);
    await svc2.start('proj_1', branch);
    await settled(svc2);

    // setup was SKIPPED → proof file not recreated, but preview still ready
    expect(fs.existsSync(path.join(worktree, 'setup-proof.txt'))).toBe(false);
    expect(svc2.getState('proj_1')).toMatchObject({ status: 'ready' });
  });

  it('fails before port allocation when real setup exits non-zero, and does NOT write the marker', async () => {
    const { worktree, branch } = makeWorktree();
    const deps = makeDeps(worktree, branch, 'echo boom >&2; exit 7');
    const svc = new PreviewSlotService(deps);

    await svc.start('proj_1', branch);
    await settled(svc);

    expect(svc.getState('proj_1')).toMatchObject({ status: 'failed', error: 'Setup command failed' });
    expect(deps.allocateCalls).toBe(0);
    expect(deps.sessionsCreated).toBe(0);
    expect(fs.existsSync(path.join(worktree, MARKER_REL))).toBe(false);
    // the real setup's stderr is surfaced in logTail
    expect(svc.getState('proj_1')?.logTail ?? '').toContain('boom');
  });
});
