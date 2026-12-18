/**
 * A job's coder that runs unconfined gets its HOME's first-run screens
 * pre-accepted before its shell spawns (onboarding + trust for its worktree);
 * a member's own terminal — no job — leaves their Claude state alone.
 * Reproduced first in a local workspace: a widget ticket's `claude <task>` sat
 * on the theme picker, then on "Is this a project you trust?" (No, exit).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IPty } from 'node-pty';
import { TerminalSessionManager, trustFolderFor, type PtySpawnFn } from './TerminalSessionManager.js';

const fakePty = (): IPty => ({
  pid: 1234, cols: 80, rows: 24, process: 'fake', handleFlowControl: false,
  onData: vi.fn(), onExit: vi.fn(), on: vi.fn(), resize: vi.fn(), clear: vi.fn(),
  write: vi.fn(), kill: vi.fn(), pause: vi.fn(), resume: vi.fn(),
} as unknown as IPty);

let home: string;
let worktree: string;
let dataDir: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-home-'));
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-'));
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-'));
});
afterEach(() => {
  for (const d of [home, worktree, dataDir]) fs.rmSync(d, { recursive: true, force: true });
});

function manager(jobCheckoutRoots?: () => readonly string[]) {
  const spawn = vi.fn().mockReturnValue(fakePty()) as unknown as PtySpawnFn;
  // As in the workspace image: the server's HOME (`/root`) is a link to the real home.
  const linkedHome = path.join(dataDir, 'root');
  fs.symlinkSync(home, linkedHome);
  return new TerminalSessionManager({ dataDir, ptySpawn: spawn, claudeHomeDir: linkedHome, ...(jobCheckoutRoots ? { jobCheckoutRoots } : {}) });
}

describe('unconfined job coder first-run state', () => {
  it("a job's terminal pre-accepts onboarding and its worktree's trust in the coder's HOME", () => {
    manager().createSession('agent-1', { shell: '/bin/bash', cwd: worktree, jobId: 'job_1' });
    const j = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
    expect(j.hasCompletedOnboarding).toBe(true);
    expect(j.projects[worktree].hasTrustDialogAccepted).toBe(true);
  });

  it('trusts the checkout root once, so later tickets under it write nothing to the owner\'s file', () => {
    const roots = path.join(dataDir, 'worktrees');
    const first = path.join(roots, 'ticket-1');
    const second = path.join(roots, 'ticket-2');
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    const m = manager(() => [roots]);
    m.createSession('agent-1', { shell: '/bin/bash', cwd: first, jobId: 'job_1' });
    const file = path.join(home, '.claude.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(j.projects[roots].hasTrustDialogAccepted).toBe(true);
    expect(j.projects[first]).toBeUndefined();
    const before = fs.statSync(file).mtimeMs;
    const bytes = fs.readFileSync(file, 'utf8');
    m.createSession('agent-2', { shell: '/bin/bash', cwd: second, jobId: 'job_2' });
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(fs.statSync(file).mtimeMs).toBe(before);
  });

  it("a member's own terminal (no job) leaves their Claude state alone", () => {
    manager().createSession('agent-1', { shell: '/bin/bash', cwd: worktree, userId: 'u1' });
    expect(fs.existsSync(path.join(home, '.claude.json'))).toBe(false);
  });
});

describe('trustFolderFor', () => {
  it('is the deepest checkout root holding the cwd, else the cwd itself', () => {
    expect(trustFolderFor('/root/worktrees/ticket-1/src', ['/root/projects', '/root/worktrees'])).toBe('/root/worktrees');
    expect(trustFolderFor('/root/worktrees', ['/root/worktrees'])).toBe('/root/worktrees');
    expect(trustFolderFor('/root/worktrees-old/x', ['/root/worktrees'])).toBe('/root/worktrees-old/x');
    expect(trustFolderFor('/tmp/elsewhere', [])).toBe('/tmp/elsewhere');
  });
});
