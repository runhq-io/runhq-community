import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CoderSandbox, CoderSandboxCwdError, forwardSignalsIntoSandbox } from './coderSandbox.js';
import { SandboxSpawnService, SandboxUnavailableError, type ProjectSandboxState, type WrapInput } from './SandboxSpawnService.js';
import type { ProcInfo, ProcSnapshot } from './procTree.js';

/**
 * A confined job's coder chat runs in the job's sandbox, as its terminal does.
 *
 * The bug: an Errors-tab ticket is untrusted, untrusted runs confined, and a
 * job created for the chat (the assigner prefers it) threw "Claude Code chat is
 * unavailable for this job" at launch — the chat process could only be spawned
 * bare, so it was refused, and the job never started its coder.
 */

let root: string;
let dataDir: string;
let ownerHome: string;
/** The worktree's real directory. */
let realWorktree: string;
/** The same directory by the name the job row (and the sandbox bind) uses. */
let linkedWorktree: string;

function state(over: Partial<ProjectSandboxState> = {}): ProjectSandboxState {
  return { projectId: 'p1', enabled: true, trusted: false, projectFolder: path.join(root, 'project'), allowlist: [], ...over };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coder-sandbox-')));
  dataDir = path.join(root, 'data');
  ownerHome = path.join(root, 'owner');
  fs.mkdirSync(path.join(root, 'project'), { recursive: true });
  fs.mkdirSync(path.join(ownerHome, '.claude'), { recursive: true });
  realWorktree = path.join(root, 'home', 'worktrees', 'ticket-1');
  fs.mkdirSync(realWorktree, { recursive: true });
  // Workspaces have `/root -> /app/data/home`: a job row names its worktree by the link.
  fs.symlinkSync(path.join(root, 'home'), path.join(root, 'r'));
  linkedWorktree = path.join(root, 'r', 'worktrees', 'ticket-1');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function sandboxWith(params: ReturnType<ConstructorParameters<typeof CoderSandbox>[0]['getSandboxParams']>) {
  const wrapCommand = vi.fn((input: WrapInput) => ({ command: 'bwrap', args: ['--chdir', input.cwd ?? '', '--', input.command, ...input.commandArgs] }));
  const sandbox = new CoderSandbox({ sandboxSpawnService: { wrapCommand, confinesAgents: () => true }, getSandboxParams: () => params, dataDir, ownerHome });
  return { sandbox, wrapCommand };
}

describe('CoderSandbox.confinementFor — the terminals’ own decision', () => {
  it('confines a strict (untrusted) run', () => {
    const { sandbox } = sandboxWith({ state: state({ enabled: false, strict: true }), worktreePath: linkedWorktree });
    expect(sandbox.confinementFor('agent-1', 'p1', 'job-1')).not.toBeNull();
  });

  it('confines a sandbox-enabled, untrusted project', () => {
    const { sandbox } = sandboxWith({ state: state(), worktreePath: linkedWorktree });
    expect(sandbox.confinementFor('agent-1', 'p1', 'job-1')).not.toBeNull();
  });

  it('runs as the account when the sandbox is off, or the project is trusted, or there is nothing to sandbox', () => {
    expect(sandboxWith({ state: state({ enabled: false }) }).sandbox.confinementFor('agent-1', 'p1', 'job-1')).toBeNull();
    expect(sandboxWith({ state: state({ trusted: true }) }).sandbox.confinementFor('agent-1', 'p1', 'job-1')).toBeNull();
    expect(sandboxWith(null).sandbox.confinementFor('agent-1', 'p1', 'job-1')).toBeNull();
    expect(sandboxWith({ state: state() }).sandbox.confinementFor('agent-1', null, null)).toBeNull();
  });

  it("uses the agent's persistent coder HOME — the one its confined terminal uses", () => {
    const { sandbox } = sandboxWith({ state: state(), worktreePath: linkedWorktree });
    expect(sandbox.confinementFor('agent-1', 'p1', 'job-1')!.homeDir).toBe(path.join(dataDir, 'coder-homes', 'agent-1'));
  });
});

describe('CoderConfinement.asSeen — the sandbox’s name for a directory', () => {
  it('names the worktree by its bind path, whichever host name it is reached by', () => {
    // The CLI records — and files the transcript under — the directory it runs
    // in. Inside the sandbox that is the bind path (`/root/worktrees/x`), the
    // same name the confined terminal's `claude` runs under.
    const c = sandboxWith({ state: state({ strict: true }), worktreePath: linkedWorktree }).sandbox.confinementFor('a', 'p1', 'j')!;
    expect(c.asSeen(realWorktree)).toBe(linkedWorktree);
    expect(c.asSeen(linkedWorktree)).toBe(linkedWorktree);
    fs.mkdirSync(path.join(realWorktree, 'pkg'));
    expect(c.asSeen(path.join(realWorktree, 'pkg'))).toBe(path.join(linkedWorktree, 'pkg'));
  });

  it('refuses a directory the sandbox does not bind', () => {
    // A strict run with a worktree binds ONLY the worktree — not the project checkout.
    const c = sandboxWith({ state: state({ strict: true }), worktreePath: linkedWorktree }).sandbox.confinementFor('a', 'p1', 'j')!;
    expect(() => c.asSeen(path.join(root, 'project'))).toThrow(CoderSandboxCwdError);
    expect(() => c.asSeen(ownerHome)).toThrow(CoderSandboxCwdError);
  });

  it('binds the project folder too for an ordinary sandboxed project', () => {
    const c = sandboxWith({ state: state(), worktreePath: linkedWorktree }).sandbox.confinementFor('a', 'p1', 'j')!;
    expect(c.asSeen(path.join(root, 'project'))).toBe(path.join(root, 'project'));
  });
});

describe('CoderConfinement.wrap', () => {
  it('runs the CLI through the terminal’s bwrap invocation, in the sandbox’s name for its cwd', () => {
    const { sandbox, wrapCommand } = sandboxWith({ state: state({ strict: true }), worktreePath: linkedWorktree });
    const c = sandbox.confinementFor('agent-1', 'p1', 'job-1')!;
    const out = c.wrap({ command: 'claude', args: ['--print'], cwd: realWorktree });

    expect(wrapCommand).toHaveBeenCalledWith(expect.objectContaining({
      command: 'claude',
      commandArgs: ['--print'],
      cwd: linkedWorktree,
      worktreePath: linkedWorktree,
      coderHomeDir: path.join(dataDir, 'coder-homes', 'agent-1'),
      sessionDir: path.join(dataDir, 'sessions', 'agent-1'),
    }));
    expect(out.command).toBe('bwrap');
    // bwrap is exec'd on the host: from a directory that exists there.
    expect(fs.existsSync(out.cwd)).toBe(true);
  });

  it('prepares the coder HOME and the scratch dir before the spawn (bwrap refuses missing bind sources)', () => {
    const c = sandboxWith({ state: state(), worktreePath: linkedWorktree }).sandbox.confinementFor('agent-1', 'p1', 'job-1')!;
    c.wrap({ command: 'claude', args: [], cwd: linkedWorktree });
    expect(fs.existsSync(path.join(c.homeDir, '.claude'))).toBe(true);
    expect(fs.existsSync(path.join(c.homeDir, '.claude.json'))).toBe(true);
    expect(fs.existsSync(c.scratchDir)).toBe(true);
  });

  it('fails closed — never spawns bare — when a strict run has nothing to be confined to', () => {
    const { sandbox, wrapCommand } = sandboxWith({ state: state({ strict: true, projectFolder: '' }) });
    const c = sandbox.confinementFor('agent-1', null, 'job-1')!;
    expect(() => c.wrap({ command: 'claude', args: [], cwd: realWorktree })).toThrow(SandboxUnavailableError);
    expect(wrapCommand).not.toHaveBeenCalled();
  });

  it('produces a real bwrap argv with the coder HOME bound and server secrets unset', () => {
    const sandbox = new CoderSandbox({
      sandboxSpawnService: new SandboxSpawnService(() => 'root-nouserns'),
      getSandboxParams: () => ({ state: state({ projectFolder: path.join(root, 'project') }), worktreePath: undefined }),
      dataDir,
      ownerHome,
    });
    const c = sandbox.confinementFor('agent-1', 'p1', null)!;
    const out = c.wrap({ command: 'claude', args: ['--print'], cwd: path.join(root, 'project') });
    expect(out.command).toBe('bwrap');
    const args = out.args;
    expect(args.slice(args.indexOf('--chdir'), args.indexOf('--chdir') + 2)).toEqual(['--chdir', path.join(root, 'project')]);
    expect(args.slice(args.indexOf('--') + 1)).toEqual(['claude', '--print']);
    expect(args.join(' ')).toContain(`--bind ${path.join(c.homeDir, '.claude')}`);
    expect(args.join(' ')).toContain('--unsetenv SERVER_TOKEN');
  });
});

describe('forwardSignalsIntoSandbox', () => {
  /** bwrap (100) → bwrap's init (101) → claude (102). */
  const proc = (pid: number, ppid: number, comm: string): ProcInfo => ({ pid, ppid, comm, starttime: '1', argv: [comm] });
  const tree: ProcSnapshot = {
    infoOf: () => undefined,
    childrenOf: () => [],
    descendantsOf: (pid) => (pid === 100 ? [proc(101, 100, 'bwrap'), proc(102, 101, 'claude')] : []),
    cwdOf: () => null,
    openFilesOf: () => [],
  };

  it("delivers a polite signal to the CLI, not to bwrap — which would SIGKILL the CLI mid-write", () => {
    const rawKill = vi.fn((_signal?: NodeJS.Signals | number) => true);
    const kill = vi.fn();
    const child = forwardSignalsIntoSandbox({ pid: 100, kill: rawKill }, { snapshot: () => tree, kill });
    child.kill('SIGTERM');
    expect(kill).toHaveBeenCalledWith(102, 'SIGTERM');
    expect(rawKill).not.toHaveBeenCalled();
  });

  it('sends SIGKILL to bwrap, which takes the whole sandbox down', () => {
    const rawKill = vi.fn((_signal?: NodeJS.Signals | number) => true);
    const kill = vi.fn();
    forwardSignalsIntoSandbox({ pid: 100, kill: rawKill }, { snapshot: () => tree, kill }).kill('SIGKILL');
    expect(rawKill).toHaveBeenCalledWith('SIGKILL');
    expect(kill).not.toHaveBeenCalled();
  });

  it('falls back to bwrap when the CLI is not there (not started, already gone)', () => {
    const rawKill = vi.fn((_signal?: NodeJS.Signals | number) => true);
    const empty: ProcSnapshot = { ...tree, descendantsOf: () => [proc(101, 100, 'bwrap')] };
    forwardSignalsIntoSandbox({ pid: 100, kill: rawKill }, { snapshot: () => empty, kill: vi.fn() }).kill('SIGTERM');
    expect(rawKill).toHaveBeenCalledWith('SIGTERM');
  });
});
