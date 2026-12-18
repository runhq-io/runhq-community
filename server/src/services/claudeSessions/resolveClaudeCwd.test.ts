import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resolveClaudeCwd,
  coderChatPlacement,
  terminalCoderPlacement,
  backingJobFor,
  canonicalizeCwd,
  type ClaudeCwdDeps,
  type ClaudeCwdJob,
} from './resolveClaudeCwd.js';

/**
 * Where a channel's Claude Code conversations live.
 *
 * The stakes: a job's terminals run in the job's worktree, so if this disagreed
 * the chat surface would open beside such a terminal and list a different
 * directory's conversations entirely.
 */

let root: string;
let projectDir: string;
let worktreeDir: string;

function depsWith(
  job: ClaudeCwdJob | null,
  project: { startingFolder?: string | null } | null = null,
): ClaudeCwdDeps {
  return {
    config: { dataDir: root },
    channelService: { get: () => ({ projectId: project ? 'p1' : null, agentConfig: null }) },
    projectService: { get: () => project },
    jobService: { listByChannel: () => (job ? [job] : []) },
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cwd-'));
  projectDir = path.join(root, 'project');
  worktreeDir = path.join(root, 'worktrees', 'ticket-abc');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('resolveClaudeCwd', () => {
  it("uses a job's worktree, so the chat sits where the job's terminals do", () => {
    const deps = depsWith({ gitWorktreePath: worktreeDir }, { startingFolder: projectDir });
    expect(resolveClaudeCwd(deps, 'chan-1')).toBe(worktreeDir);
  });

  it('falls back to the project folder for a channel with no job', () => {
    expect(resolveClaudeCwd(depsWith(null, { startingFolder: projectDir }), 'chan-1')).toBe(projectDir);
  });

  it('falls back to the project folder when the worktree has been removed', () => {
    // A merged job's worktree gets cleaned up; resuming into a path that no
    // longer exists would fail at spawn rather than degrade.
    fs.rmSync(worktreeDir, { recursive: true, force: true });
    const deps = depsWith({ gitWorktreePath: worktreeDir }, { startingFolder: projectDir });
    expect(resolveClaudeCwd(deps, 'chan-1')).toBe(projectDir);
  });

  it('ignores an empty worktree path', () => {
    const deps = depsWith({ gitWorktreePath: null }, { startingFolder: projectDir });
    expect(resolveClaudeCwd(deps, 'chan-1')).toBe(projectDir);
  });

  it('creates a per-channel directory when there is nothing else', () => {
    const cwd = resolveClaudeCwd(depsWith(null, null), 'chan-1');
    expect(cwd).toBe(path.resolve(root, 'sessions', 'chan-1'));
    expect(fs.existsSync(cwd)).toBe(true);
  });
});

describe('coderChatPlacement', () => {
  const confinement = { homeDir: '/data/coder-homes/chan-1' } as never;

  it("puts a confined job's chat in the sandbox its terminal runs in", () => {
    const asked: unknown[][] = [];
    const deps: ClaudeCwdDeps = {
      ...depsWith({ id: 'job-1', projectId: 'p1', untrusted: true, gitWorktreePath: worktreeDir }),
      coderSandbox: { confinementFor: (...args: unknown[]) => { asked.push(args); return confinement; } },
    };
    expect(coderChatPlacement(deps, 'chan-1')).toEqual({ confinement, env: { RUNHQ_AGENT_ID: 'chan-1' }, callSource: 'job' });
    expect(asked).toEqual([['chan-1', 'p1', 'job-1']]);
  });

  it('runs an unconfined channel as the account', () => {
    const deps: ClaudeCwdDeps = {
      ...depsWith({ id: 'job-1', untrusted: false, gitWorktreePath: worktreeDir }),
      coderSandbox: { confinementFor: () => null },
    };
    expect(coderChatPlacement(deps, 'chan-1')).toEqual({ confinement: null, env: { RUNHQ_AGENT_ID: 'chan-1' }, callSource: 'job' });
  });

  it('refuses an untrusted job outright when the server has no sandbox to put it in — never runs it unconfined', () => {
    const placement = coderChatPlacement(depsWith({ untrusted: true, gitWorktreePath: worktreeDir }), 'chan-1');
    expect(placement).toEqual({ unavailable: expect.stringMatching(/confined/i) });
  });

  it('allows an ordinary job and an ordinary channel without a sandbox', () => {
    expect(coderChatPlacement(depsWith({ untrusted: false, gitWorktreePath: worktreeDir }), 'chan-1')).toEqual({ confinement: null, env: { RUNHQ_AGENT_ID: 'chan-1' }, callSource: 'job' });
    // A channel with no job: its chat's model calls are a chat's, not a job's (coderUsageAttribution.ts).
    expect(coderChatPlacement(depsWith(null), 'chan-1')).toEqual({ confinement: null, env: { RUNHQ_AGENT_ID: 'chan-1' }, callSource: 'chat' });
  });

  // A job's chat coder must run with what the job's terminal shell gets:
  // without RUNHQ_JOB_ID / RUNHQ_READY_TOKEN, `runhq ready-for-review` says
  // "This terminal is not linked to a RunHQ job". Every chat spawn reads its
  // placement, so the job's env travels with it — a pane re-opening the
  // conversation, an effort change re-attaching it, a terminal take-over.
  it("gives a job's chat the job's environment, decided by the same job as its sandbox", () => {
    const asked: string[] = [];
    const deps = {
      ...depsWith({ id: 'job-1', untrusted: false, gitWorktreePath: worktreeDir }),
      jobEnv: (jobId: string) => { asked.push(jobId); return { RUNHQ_JOB_ID: jobId, RUNHQ_READY_TOKEN: `tok-${jobId}` }; },
    };
    expect(coderChatPlacement(deps, 'chan-1')).toEqual({
      confinement: null,
      env: { RUNHQ_JOB_ID: 'job-1', RUNHQ_READY_TOKEN: 'tok-job-1', RUNHQ_AGENT_ID: 'chan-1' },
      callSource: 'job',
    });
    // The job a caller names wins over the channel's first.
    expect(coderChatPlacement(deps, 'chan-1', { id: 'job-2' })).toEqual({
      confinement: null,
      env: { RUNHQ_JOB_ID: 'job-2', RUNHQ_READY_TOKEN: 'tok-job-2', RUNHQ_AGENT_ID: 'chan-1' },
      callSource: 'job',
    });
    // No job, no job env.
    expect(coderChatPlacement(deps, 'chan-1', null)).toEqual({ confinement: null, env: { RUNHQ_AGENT_ID: 'chan-1' }, callSource: 'chat' });
    expect(asked).toEqual(['job-1', 'job-2']);
  });

  it("gives a take-over the env of the TERMINAL's job", () => {
    const deps = {
      ...depsWith({ id: 'job-1', gitWorktreePath: worktreeDir }),
      jobs: { get: (id: string) => ({ id }) },
      jobEnv: (jobId: string) => ({ RUNHQ_JOB_ID: jobId }),
    };
    expect(terminalCoderPlacement(deps, { agentId: 'chan-1', jobId: 'job-7' })).toEqual({
      confinement: null,
      env: { RUNHQ_JOB_ID: 'job-7', RUNHQ_AGENT_ID: 'chan-1' },
      callSource: 'job',
    });
  });
});

describe('backingJobFor', () => {
  it('returns the channel job, or null', () => {
    expect(backingJobFor(depsWith({ gitWorktreePath: worktreeDir }), 'chan-1')?.gitWorktreePath).toBe(
      worktreeDir,
    );
    expect(backingJobFor(depsWith(null), 'chan-1')).toBeNull();
  });
});

describe('canonicalization — the bug that made conversations invisible', () => {
  // A workspace has `/root` symlinked to `/app/data/home`, so a job stored as
  // `/root/worktrees/x` really lives at `/app/data/home/worktrees/x`. The CLI
  // names a conversation's folder after the RESOLVED path (verified by running
  // `claude` inside a symlinked directory), so handing the un-resolved path to
  // the catalog looks somewhere that does not exist and finds nothing.
  it('resolves a symlinked worktree to the path the CLI will record under', () => {
    const link = path.join(root, 'link-to-worktree');
    fs.symlinkSync(worktreeDir, link);
    const deps = depsWith({ gitWorktreePath: link }, { startingFolder: projectDir });
    expect(resolveClaudeCwd(deps, 'chan-1')).toBe(fs.realpathSync(worktreeDir));
  });

  it('resolves a symlinked project folder too', () => {
    const link = path.join(root, 'link-to-project');
    fs.symlinkSync(projectDir, link);
    const deps = depsWith(null, { startingFolder: link });
    expect(resolveClaudeCwd(deps, 'chan-1')).toBe(fs.realpathSync(projectDir));
  });

  it('hands back a path it cannot resolve rather than throwing', () => {
    const missing = path.join(root, 'nope');
    expect(canonicalizeCwd(missing)).toBe(missing);
  });

  it('leaves an already-canonical path alone', () => {
    expect(canonicalizeCwd(worktreeDir)).toBe(fs.realpathSync(worktreeDir));
  });
});
