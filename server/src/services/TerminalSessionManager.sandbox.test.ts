/**
 * TerminalSessionManager — sandbox integration tests
 *
 * Verifies the projectId plumbing wired up in Task 8: when a project has the
 * filesystem sandbox enabled and untrusted, createSession routes the PTY
 * spawn through SandboxSpawnService.wrapCommand so the shell ends up running
 * inside `bwrap`.
 *
 * The actual argv produced by SandboxSpawnService is exhaustively covered by
 * SandboxSpawnService.test.ts. These tests verify the integration: that the
 * right command/args/cwd reach the underlying pty.spawn call (stubbed via the
 * `ptySpawn` injection point) under each of the relevant project states.
 */

import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IPty } from 'node-pty';
import { TerminalSessionManager, type PtySpawnFn } from './TerminalSessionManager.js';
import {
  SandboxSpawnService,
  SandboxUnavailableError,
  type ProjectSandboxState,
} from './SandboxSpawnService.js';

const baseState = (overrides: Partial<ProjectSandboxState> = {}): ProjectSandboxState => ({
  projectId: 'p1',
  enabled: false,
  trusted: false,
  projectFolder: '/tmp',
  allowlist: [],
  ...overrides,
});

/**
 * Build a fake IPty that matches the interface TerminalSessionManager uses.
 * onData/onExit handlers are no-ops so PTY events never fire during tests.
 */
const makeFakePty = (): IPty => ({
  pid: 1234,
  cols: 80,
  rows: 24,
  process: 'fake',
  handleFlowControl: false,
  onData: vi.fn(),
  onExit: vi.fn(),
  on: vi.fn(),
  resize: vi.fn(),
  clear: vi.fn(),
  write: vi.fn(),
  kill: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
} as unknown as IPty);

const makeStubSpawn = (): { spawn: PtySpawnFn; mock: ReturnType<typeof vi.fn> } => {
  const fakePty = makeFakePty();
  const mock = vi.fn().mockReturnValue(fakePty);
  return { spawn: mock as unknown as PtySpawnFn, mock };
};

describe('TerminalSessionManager sandbox integration', () => {
  it('spawns shell unchanged when no projectId is provided', () => {
    const { spawn, mock } = makeStubSpawn();

    const tm = new TerminalSessionManager({ dataDir: '/tmp/test', ptySpawn: spawn });
    tm.createSession('agent-1', { shell: '/bin/bash' });

    expect(mock).toHaveBeenCalledTimes(1);
    expect(mock.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('spawns shell unchanged when sandbox is disabled', () => {
    const { spawn, mock } = makeStubSpawn();
    const state = baseState({ enabled: false });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(),
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1' });

    expect(mock.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('spawns shell unchanged when project is trusted', () => {
    const { spawn, mock } = makeStubSpawn();
    const state = baseState({ enabled: true, trusted: true });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(),
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1' });

    expect(mock.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('spawns shell unchanged when getSandboxParams returns null', () => {
    const { spawn, mock } = makeStubSpawn();

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(),
      getSandboxParams: () => null,
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1' });

    expect(mock.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('wraps in bwrap when sandbox is enabled and untrusted', () => {
    const { spawn, mock } = makeStubSpawn();
    // /tmp is a real folder, so the cwd we pass through pty.spawn is valid.
    const state = baseState({ enabled: true, trusted: false, projectFolder: '/tmp' });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'), // a host bubblewrap confines on, whatever the test machine is
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1' });

    const [command, args, opts] = mock.mock.calls[0];
    expect(command).toBe('bwrap');
    // The original /bin/bash should still appear in args (after the -- separator)
    expect((args as string[]).indexOf('/bin/bash')).toBeGreaterThan(-1);
    // pty.spawn cwd should be the host project folder, not the sandbox cwd
    expect((opts as { cwd: string }).cwd).toBe('/tmp');
  });

  it('creates the bound sessionDir and scrollbackDir on disk before a confined spawn (bwrap --bind needs SRC to exist)', () => {
    // Regression: a strict spawn binds `<dataDir>/sessions/<agentId>` and
    // `<dataDir>/terminal-scrollback/<jobId>` into the sandbox, but nothing
    // created them — so real bwrap died with "Can't find source path …" and the
    // confined PTY vanished within 2s (widget agent showed no terminal). The
    // stub spawn hid it; assert the dirs actually exist on disk.
    const { spawn, mock } = makeStubSpawn();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsm-sandbox-'));
    const state = baseState({ strict: true, projectFolder: '/tmp' });
    const tm = new TerminalSessionManager({
      dataDir,
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'), // force operable
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-xyz', { shell: '/bin/bash', projectId: 'p1', jobId: 'job-xyz' });

    const sessionDir = path.join(dataDir, 'sessions', 'agent-xyz');
    const scrollbackDir = path.join(dataDir, 'terminal-scrollback', 'job-xyz');
    expect(fs.existsSync(sessionDir)).toBe(true);
    expect(fs.existsSync(scrollbackDir)).toBe(true);
    // and they are actually bound into the bwrap argv
    const argsStr = (mock.mock.calls[0][1] as string[]).join(' ');
    expect(argsStr).toContain(sessionDir);
    expect(argsStr).toContain(scrollbackDir);

    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('binds worktreePath when set on the job', () => {
    const { spawn, mock } = makeStubSpawn();
    const state = baseState({ enabled: true, trusted: false, projectFolder: '/tmp' });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'),
      getSandboxParams: () => ({ state, worktreePath: '/tmp/wt' }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1', jobId: 'j1' });

    const [, args, opts] = mock.mock.calls[0];
    const argsStr = (args as string[]).join(' ');
    expect(argsStr).toMatch(/--bind \/tmp\/wt \/tmp\/wt/);
    // pty.spawn cwd should prefer the worktree (it's the host path bwrap will chdir into)
    expect((opts as { cwd: string }).cwd).toBe('/tmp/wt');
  });

  it('does not wrap when sandboxSpawnService is omitted', () => {
    // Edge case: getSandboxParams returns enabled state but sandboxSpawnService
    // is not configured. Without the wrap service we can't apply the sandbox,
    // so we must NOT wrap (fall back to legacy unwrapped spawn).
    const { spawn, mock } = makeStubSpawn();
    const state = baseState({ enabled: true, trusted: false });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      // sandboxSpawnService intentionally omitted
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1' });

    expect(mock.mock.calls[0][0]).toBe('/bin/bash');
  });

  it('wraps a strict spawn even when the project sandbox is disabled', () => {
    const { spawn, mock } = makeStubSpawn();
    // enabled:false, trusted:true — the legacy (non-strict) gate would skip
    // wrapping entirely, but strict:true (untrusted job + worktree rules on)
    // must force confinement regardless of the project's own sandbox config.
    const state = baseState({ enabled: false, trusted: true, projectFolder: '/tmp', strict: true, deniedGlobs: ['.env'] });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'),
      getSandboxParams: () => ({ state }),
    });
    tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1', jobId: 'j1' });

    expect(mock.mock.calls[0][0]).toBe('bwrap');
  });

  it('refuses to spawn (throws SandboxUnavailableError) when strict confinement is unavailable', () => {
    const { spawn } = makeStubSpawn();
    const state = baseState({ enabled: false, trusted: true, projectFolder: '/tmp', strict: true, deniedGlobs: ['.env'] });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'none'),
      getSandboxParams: () => ({ state }),
    });

    expect(() => tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1', jobId: 'j1' }))
      .toThrow(SandboxUnavailableError);
  });

  it('confines a spawn from jobId ALONE — no projectId in options (fail-open regression)', () => {
    // Regression for the finding: several call sites (terminalResolver,
    // JobCreator, jobs.ts, agents.ts) only pass jobId, never projectId. The
    // gate must still fire and derive params from jobId so those paths are
    // confined, not silently unwrapped.
    const { spawn, mock } = makeStubSpawn();
    const state = baseState({ enabled: true, trusted: false, projectFolder: '/tmp' });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'),
      getSandboxParams: (projectId, jobId) => {
        // projectId must be undefined here — proves the gate fired from jobId alone.
        expect(projectId).toBeUndefined();
        expect(jobId).toBe('j1');
        return { state };
      },
    });
    tm.createSession('agent-1', { shell: '/bin/bash', jobId: 'j1' });

    const [command, args] = mock.mock.calls[0];
    expect(command).toBe('bwrap');
    expect((args as string[]).indexOf('/bin/bash')).toBeGreaterThan(-1);
  });

  it('refuses to spawn (throws SandboxUnavailableError) from jobId ALONE when strict confinement is unavailable', () => {
    const { spawn } = makeStubSpawn();
    const state = baseState({ enabled: false, trusted: true, projectFolder: '/tmp', strict: true, deniedGlobs: ['.env'] });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'none'),
      getSandboxParams: () => ({ state }),
    });

    expect(() => tm.createSession('agent-1', { shell: '/bin/bash', jobId: 'j1' }))
      .toThrow(SandboxUnavailableError);
  });

  it('refuses to spawn (throws SandboxUnavailableError) when strict and the project has no projectFolder', () => {
    // Mirrors server.ts's getSandboxParams: an untrusted job whose project has
    // no startingFolder must fail CLOSED (empty projectFolder + strict:true),
    // never fall through to an unwrapped spawn — even when userns mode is
    // otherwise available, since there's no folder to bind-mount/confine to.
    const { spawn } = makeStubSpawn();
    const state = baseState({ enabled: false, trusted: true, projectFolder: '', strict: true, deniedGlobs: ['.env'] });

    const tm = new TerminalSessionManager({
      dataDir: '/tmp/test',
      ptySpawn: spawn,
      sandboxSpawnService: new SandboxSpawnService(() => 'userns'),
      getSandboxParams: () => ({ state }),
    });

    expect(() => tm.createSession('agent-1', { shell: '/bin/bash', projectId: 'p1', jobId: 'j1' }))
      .toThrow(SandboxUnavailableError);
  });
});
