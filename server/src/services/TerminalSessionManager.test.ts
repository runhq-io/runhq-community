/**
 * TerminalSessionManager Tests
 *
 * BUG REPRODUCTION TESTS for:
 * 1. Terminal tab disappears when switching agents (remote server)
 *    - Root cause: Terminal sessions are stored in-memory only
 *    - When getSessionsForAgent is called after reconnection, sessions may be lost
 *
 * 2. Race condition when terminal output arrives before xterm is ready
 *    - This is a client-side issue in TerminalViewport.tsx
 *    - The server test verifies session persistence behavior
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { TerminalSessionManager } from './TerminalSessionManager.js';

describe('TerminalSessionManager', () => {
  let manager: TerminalSessionManager;

  beforeEach(() => {
    manager = new TerminalSessionManager({
      defaultCwd: process.cwd(),
    });
  });

  afterEach(() => {
    manager.closeAll();
  });

  describe('Session creation and retrieval', () => {
    it('should create a terminal session for an agent', () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      expect(sessionId).toBeDefined();
      expect(sessionId).toMatch(/^terminal-[0-9a-f-]{36}$/);

      const session = manager.getSession(sessionId);
      expect(session).toBeDefined();
      expect(session?.agentId).toBe(agentId);
    });

    it('should return session by getSessionsForAgent', () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      const sessions = manager.getSessionsForAgent(agentId);
      expect(sessions).toHaveLength(1);
      expect(sessions[0].id).toBe(sessionId);
      expect(sessions[0].agentId).toBe(agentId);
    });

    it('should return empty array for agent with no sessions', () => {
      const sessions = manager.getSessionsForAgent('agent_nonexistent');
      expect(sessions).toHaveLength(0);
    });

    it('should track multiple sessions for the same agent', () => {
      const agentId = 'agent_123';
      const sessionId1 = manager.createSession(agentId);
      const sessionId2 = manager.createSession(agentId);

      expect(sessionId1).not.toBe(sessionId2);

      const sessions = manager.getSessionsForAgent(agentId);
      expect(sessions).toHaveLength(2);
    });

    it('should track sessions for different agents separately', () => {
      const agentId1 = 'agent_123';
      const agentId2 = 'agent_456';

      manager.createSession(agentId1);
      manager.createSession(agentId1);
      manager.createSession(agentId2);

      expect(manager.getSessionsForAgent(agentId1)).toHaveLength(2);
      expect(manager.getSessionsForAgent(agentId2)).toHaveLength(1);
    });
  });

  describe('Session state', () => {
    it('should return session state', () => {
      const agentId = 'agent_123';
      // The activity probe is injected: a real login shell spawns transient
      // children while sourcing its profile, which would make `isRunning`
      // flap depending on when the probe looks.
      const idle = { foreground: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, inputReader: null };
      const probed = new TerminalSessionManager({
        defaultCwd: process.cwd(),
        stateProbe: (targets) => new Map(targets.map((t) => [t.sessionId, idle])),
      });
      const sessionId = probed.createSession(agentId, { cwd: process.cwd() });

      const state = probed.getState(sessionId);
      probed.closeAll();
      expect(state).toBeDefined();
      expect(state?.cwd).toBe(process.cwd());
      // A shell sitting at its prompt is not "running" anything — `isRunning`
      // used to be hard-coded true for any live session, which lit the header
      // pill permanently. It now reads the process tree.
      expect(state?.isRunning).toBe(false);
      expect(state?.currentCommand).toBeNull();
      expect(state?.claude).toBeNull();
    });

    it('should return null for non-existent session state', () => {
      const state = manager.getState('terminal-nonexistent');
      expect(state).toBeNull();
    });
  });

  describe('Session closure', () => {
    it('should close a session', () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      expect(manager.hasSession(sessionId)).toBe(true);

      manager.close(sessionId);

      // Session should be removed after close
      expect(manager.hasSession(sessionId)).toBe(false);
      expect(manager.getSession(sessionId)).toBeUndefined();
    });

    it('should close all sessions for an agent', () => {
      const agentId = 'agent_123';
      manager.createSession(agentId);
      manager.createSession(agentId);
      manager.createSession('agent_456');

      expect(manager.getSessionsForAgent(agentId)).toHaveLength(2);
      expect(manager.getSessionsForAgent('agent_456')).toHaveLength(1);

      manager.closeAllForAgent(agentId);

      expect(manager.getSessionsForAgent(agentId)).toHaveLength(0);
      expect(manager.getSessionsForAgent('agent_456')).toHaveLength(1);
    });

    it('should close all sessions', () => {
      manager.createSession('agent_123');
      manager.createSession('agent_456');

      expect(manager.getSessionCount()).toBe(2);

      manager.closeAll();

      expect(manager.getSessionCount()).toBe(0);
    });
  });

  /**
   * BUG REPRODUCTION: Terminal tab disappears when switching agents
   *
   * This test demonstrates the root cause of the bug:
   * - Terminal sessions are stored ONLY in memory
   * - When the client switches agents and calls getSessionsForAgent,
   *   sessions are correctly returned IF the server hasn't restarted
   * - However, if the server restarts or the process is killed,
   *   all sessions are lost
   *
   * The fix would require:
   * 1. Persisting session metadata to the database
   * 2. Or keeping PTY sessions alive and reconnectable
   */
  describe('BUG REPRODUCTION: Terminal disappears on agent switch', () => {
    it('should persist sessions when switching between agents (same manager)', () => {
      // Create terminals for two agents
      const agent1 = 'agent_123';
      const agent2 = 'agent_456';

      const session1 = manager.createSession(agent1);
      const session2 = manager.createSession(agent2);

      // Simulate client switching to agent2
      const agent2Sessions = manager.getSessionsForAgent(agent2);
      expect(agent2Sessions).toHaveLength(1);
      expect(agent2Sessions[0].id).toBe(session2);

      // Simulate client switching back to agent1
      const agent1Sessions = manager.getSessionsForAgent(agent1);
      expect(agent1Sessions).toHaveLength(1);
      expect(agent1Sessions[0].id).toBe(session1);
    });

    it('DEMONSTRATES BUG: sessions lost when manager is recreated (simulating server restart)', () => {
      // Create a terminal session
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      expect(manager.getSessionsForAgent(agentId)).toHaveLength(1);

      // Simulate server restart by creating new manager instance
      manager.closeAll(); // Clean up old sessions
      const newManager = new TerminalSessionManager({
        defaultCwd: process.cwd(),
      });

      // BUG: Sessions are lost after "restart"
      // This is the root cause of "terminal tab disappears" for remote servers
      const sessions = newManager.getSessionsForAgent(agentId);
      expect(sessions).toHaveLength(0); // This is the bug!

      // Client sees empty sessions array and doesn't show terminal tab
      newManager.closeAll();
    });
  });

  describe('Session events', () => {
    it('should emit output events', async () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      const outputPromise = new Promise<{ sessionId: string; data: string }>((resolve) => {
        manager.once('output', (sid, data) => {
          resolve({ sessionId: sid, data });
        });
      });

      // Write to terminal (this should trigger output)
      manager.write(sessionId, 'echo test\n');

      // Wait a bit for output or timeout
      const result = await Promise.race([
        outputPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
      ]);

      // Note: Output may or may not arrive depending on shell startup time
      // This test is mainly to verify the event mechanism works
      if (result) {
        expect(result.sessionId).toBe(sessionId);
        expect(typeof result.data).toBe('string');
      }
    });

    it('should emit exit event when session is closed', async () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      const exitPromise = new Promise<{ sessionId: string; code: number }>((resolve) => {
        manager.once('exit', (sid, code) => {
          resolve({ sessionId: sid, code });
        });
      });

      // Close the session
      manager.close(sessionId);

      // Wait for exit event
      const result = await Promise.race([
        exitPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
      ]);

      // Exit event should be emitted
      if (result) {
        expect(result.sessionId).toBe(sessionId);
        expect(typeof result.code).toBe('number');
      }
    });

    // node-pty reports a signal death as {exitCode: 0, signal: N} — there is no
    // exit code in the wait(2) status. Emitting that 0 verbatim let consumers
    // read "killed by Ctrl+C" as "finished successfully" (a Ctrl+C'd deploy was
    // recorded as a successful production release). The event reports the POSIX
    // 128+N code instead, and carries the raw signal alongside it.
    it('reports a signal death as 128+signal, never as exit 0', async () => {
      const sessionId = manager.createSession('agent_signal', {
        command: 'echo READY; sleep 30',
        cwd: process.cwd(),
      });

      const exit = new Promise<{ code: number; signal: number }>((resolve) => {
        manager.once('exit', (sid: string, code: number, signal: number) => {
          if (sid === sessionId) resolve({ code, signal });
        });
      });

      // Wait for the shell to reach the command, then Ctrl+C it.
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && !(manager.getCleanLog(sessionId) ?? '').includes('READY')) {
        await new Promise((r) => setTimeout(r, 25));
      }
      manager.write(sessionId, '\x03');

      const result = await Promise.race([
        exit,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
      ]);

      expect(result).not.toBeNull();
      expect(result!.signal).toBe(2); // SIGINT
      expect(result!.code).toBe(130); // 128 + SIGINT
    }, 30_000);
  });

  describe('Resize behavior', () => {
    it('should update session dimensions on resize', () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId, { cols: 80, rows: 24 });

      const session = manager.getSession(sessionId);
      expect(session?.cols).toBe(80);
      expect(session?.rows).toBe(24);

      manager.resize(sessionId, 120, 40);

      const resizedSession = manager.getSession(sessionId);
      expect(resizedSession?.cols).toBe(120);
      expect(resizedSession?.rows).toBe(40);
    });

    it('should return false for resize on non-existent session', () => {
      const result = manager.resize('terminal-nonexistent', 120, 40);
      expect(result).toBe(false);
    });
  });

  /**
   * REGRESSION: the replay a (re)connecting client got used to be sliced from
   * the last resize offset — every browser resize, multi-viewer min-dim
   * negotiation or WS reconnect amputated progressively more history ("I keep
   * getting into situations where I can't scroll up"). The screen snapshot is
   * built from the whole retained history and reflowed through every resize.
   */
  describe('Screen snapshot scrollback preservation', () => {
    it('preserves output across multiple resize events', async () => {
      // History the server holds for the session (the restored-scrollback
      // path — the one that builds the screen from the raw history).
      const sessionId = manager.createSession('agent_replay', {
        cols: 80,
        rows: 24,
        initialScrollback: '<<<MARK_BEFORE_FIRST_RESIZE>>>\r\n',
      });
      const session = manager.getSession(sessionId)!;

      manager.resize(sessionId, 100, 30);
      session.outputBuffer += '<<<MARK_BETWEEN_RESIZES>>>\r\n';
      manager.resize(sessionId, 120, 40);
      session.outputBuffer += '<<<MARK_AFTER_SECOND_RESIZE>>>\r\n';

      const snapshot = await manager.getScreenSnapshot(sessionId);
      expect(snapshot).not.toBeNull();
      expect(snapshot!.cols).toBe(120);
      expect(snapshot!.rows).toBe(40);
      expect(snapshot!.data).toContain('<<<MARK_BEFORE_FIRST_RESIZE>>>');
      expect(snapshot!.data).toContain('<<<MARK_BETWEEN_RESIZES>>>');
      expect(snapshot!.data).toContain('<<<MARK_AFTER_SECOND_RESIZE>>>');
    });
  });

  describe('Write behavior', () => {
    it('should return true for write to existing session', () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      const result = manager.write(sessionId, 'test');
      expect(result).toBe(true);
    });

    it('should return false for write to non-existent session', () => {
      const result = manager.write('terminal-nonexistent', 'test');
      expect(result).toBe(false);
    });

    // A command that traps SIGINT and exits 0 leaves NO trace of the interrupt
    // in its exit status, so "was this asked to stop?" is only answerable from
    // the write side. The session records it; consumers read it at exit.
    it('records that Ctrl+C was written into the session', () => {
      const sessionId = manager.createSession('agent_ctrlc');

      expect(manager.wasInterrupted(sessionId)).toBe(false);

      manager.write(sessionId, 'echo hi\n');
      expect(manager.wasInterrupted(sessionId)).toBe(false);

      manager.write(sessionId, '\x03');
      expect(manager.wasInterrupted(sessionId)).toBe(true);
    });

    it('reports no interrupt for an unknown session', () => {
      expect(manager.wasInterrupted('terminal-nonexistent')).toBe(false);
    });
  });

  /**
   * BUG REPRODUCTION: Terminal output wraps at wrong column width
   *
   * User reports: PowerShell `ls` output wraps at ~4 characters instead of 120+ columns.
   * The "Name" column shows ".antigravity" as ".an\ntig\nrav\nity", ".cache" as ".ca\nche"
   *
   * This suggests the PTY thinks it has only ~50-60 columns when it should have 120+.
   *
   * This test verifies that:
   * 1. Server creates PTY with correct default dimensions (120x30)
   * 2. PowerShell actually sees the correct terminal size
   * 3. Resize commands properly update the PTY dimensions
   */
  describe('BUG REPRODUCTION: Terminal column width', () => {
    it('should create PTY with correct default dimensions (120x30)', async () => {
      const agentId = 'agent_123';
      const sessionId = manager.createSession(agentId);

      // Server-side session should have correct dimensions
      const session = manager.getSession(sessionId);
      expect(session?.cols).toBe(120);
      expect(session?.rows).toBe(30);
    });

    // These four scenarios previously drove a real shell PTY and slept while
    // asserting on in-memory session state. Under full-suite load the shell
    // process can die mid-sleep, which fires onExit, deletes the session, and
    // turns every `getSession()?.cols` assertion into `undefined` (flaky
    // deploy preflights). Every real assertion here is about the manager's own
    // state and the dimensions it forwards to the PTY, so they use the
    // injected `ptySpawn` stub — the shell-visible side (tput/ls output) was
    // only ever console.logged, never asserted on non-Windows platforms.
    function stubManager() {
      const resizeCalls: Array<{ cols: number; rows: number }> = [];
      let spawnOpts: { cols?: number; rows?: number } | undefined;
      const ptySpawn = vi.fn((_file: string, _args: string | string[], opts: { cols?: number; rows?: number }) => {
        spawnOpts = opts;
        return {
          onData: () => ({ dispose() {} }),
          onExit: () => ({ dispose() {} }),
          write() {}, kill() {}, pause() {}, resume() {},
          resize(cols: number, rows: number) { resizeCalls.push({ cols, rows }); },
          pid: 123, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
        } as unknown as IPty;
      });
      const mgr = new TerminalSessionManager({ defaultCwd: process.cwd(), ptySpawn });
      return { mgr, resizeCalls, getSpawnOpts: () => spawnOpts };
    }

    it('spawns the PTY with the requested dimensions (120x30)', () => {
      const { mgr, getSpawnOpts } = stubManager();
      const sessionId = mgr.createSession('agent_123', { cols: 120, rows: 30 });

      // The PTY process is spawned with exactly the session's dimensions —
      // this is what the shell's $COLUMNS/tput ultimately reflect.
      expect(getSpawnOpts()?.cols).toBe(120);
      expect(getSpawnOpts()?.rows).toBe(30);

      const session = mgr.getSession(sessionId);
      expect(session?.cols).toBe(120);
      expect(session?.rows).toBe(30);
    });

    it('resize propagates the new dimensions to the PTY and session state', () => {
      const { mgr, resizeCalls } = stubManager();
      const sessionId = mgr.createSession('agent_123', { cols: 80, rows: 24 });

      const ok = mgr.resize(sessionId, 120, 30);

      expect(ok).toBe(true);
      // node-pty resize is what sends SIGWINCH so the shell re-reads its size
      expect(resizeCalls).toContainEqual({ cols: 120, rows: 30 });

      const session = mgr.getSession(sessionId);
      expect(session?.cols).toBe(120);
      expect(session?.rows).toBe(30);
    });

    it('SIMULATES CLIENT BUG: what happens if client sends wrong dimensions', () => {
      const { mgr, resizeCalls } = stubManager();
      // Server creates with 120x30 (correct default)
      const sessionId = mgr.createSession('agent_123');

      // SIMULATE BUG: Client sends a resize with wrong small dimensions.
      // This could happen if xterm.js calculates dimensions before container is laid out
      mgr.resize(sessionId, 50, 20);

      // Now the PTY is 50 columns wide - this is the bug!
      const session = mgr.getSession(sessionId);
      expect(session?.cols).toBe(50); // This proves client-sent resize affects the PTY
      expect(session?.rows).toBe(20);
      expect(resizeCalls).toContainEqual({ cols: 50, rows: 20 });
    });

    /**
     * Captures a reported bug.
     *
     * `ls` output wrapped at ~4 characters in the Name column,
     * showing ".antigravity" as ".an\ntig\nrav\nity", ".cache" as ".ca\nche", etc.
     *
     * The race condition:
     * 1. Server creates PTY with 120x30 (correct)
     * 2. Client sends resize with wrong small dimensions (simulating xterm.js miscalculation)
     * 3. Command output wraps incorrectly
     *
     * ROOT CAUSE IDENTIFIED: The client's xterm.js sends resize() calls with wrong
     * dimensions when the container is not fully laid out (e.g., terminal tab is
     * initially hidden, container is collapsed during React render, etc.).
     *
     * The server trusts whatever dimensions the client sends, so the PTY gets
     * resized to the wrong size, causing output to wrap incorrectly.
     */
    it('ls output wraps incorrectly when client sends wrong dimensions', () => {
      const { mgr } = stubManager();
      // Server creates with 120x30 (correct default) - same as production
      const sessionId = mgr.createSession('agent_123');

      // Verify server created with correct default
      expect(mgr.getSession(sessionId)?.cols).toBe(120);

      // ======= THIS IS THE BUG =======
      // Client sends resize with WRONG dimensions.
      // In production, this happens when xterm.js calculates size before container is laid out.
      // The client code has a sanity check for cols < 40, but that's not enough:
      // a container that's 450px wide with 13px font might calculate to ~50 cols.
      mgr.resize(sessionId, 50, 20);

      // PTY is now 50 columns - with only 50 columns, long `ls` filenames WILL
      // wrap; in a proper 120-column terminal they would not.
      const session = mgr.getSession(sessionId);
      expect(session?.cols).toBe(50); // Bug: should be 120

      // This is what SHOULD be true after the fix:
      // expect(session?.cols).toBe(120);
    });
  });


  describe('createSession default label', () => {
    it('assigns terminal_1 when no label is passed and no other sessions exist for the job', () => {
      const id = manager.createSession('agent-1', { jobId: 'job-1' });
      expect(manager.getSession(id)?.label).toBe('terminal_1');
    });

    it('assigns terminal_2 when terminal_1 exists for the same job', () => {
      manager.createSession('agent-1', { jobId: 'job-1' }); // → terminal_1
      const id2 = manager.createSession('agent-1', { jobId: 'job-1' });
      expect(manager.getSession(id2)?.label).toBe('terminal_2');
    });

    it('fills the smallest gap (terminal_1 + terminal_3 present → next is terminal_2)', () => {
      manager.createSession('agent-1', { jobId: 'job-1', label: 'terminal_1' });
      manager.createSession('agent-1', { jobId: 'job-1', label: 'terminal_3' });
      const id = manager.createSession('agent-1', { jobId: 'job-1' });
      expect(manager.getSession(id)?.label).toBe('terminal_2');
    });

    it('ignores custom labels when picking the next terminal_<N>', () => {
      manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      const id = manager.createSession('agent-1', { jobId: 'job-1' });
      expect(manager.getSession(id)?.label).toBe('terminal_1');
    });

    it('respects an explicit label even when one already exists with that name', () => {
      const id1 = manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      const id2 = manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      expect(manager.getSession(id1)?.label).toBe('server');
      expect(manager.getSession(id2)?.label).toBe('server');
    });

    it('scopes the counter per job — job-A and job-B both start at terminal_1', () => {
      const a = manager.createSession('agent-1', { jobId: 'job-A' });
      const b = manager.createSession('agent-1', { jobId: 'job-B' });
      expect(manager.getSession(a)?.label).toBe('terminal_1');
      expect(manager.getSession(b)?.label).toBe('terminal_1');
    });

    it('increments terminal_<N> for anonymous sessions (no jobId)', () => {
      const a = manager.createSession('agent-1', {});
      const b = manager.createSession('agent-1', {});
      expect(manager.getSession(a)?.label).toBe('terminal_1');
      expect(manager.getSession(b)?.label).toBe('terminal_2');
    });
  });

  describe('getSessionByLabel', () => {
    it('returns undefined when no session matches the label', () => {
      manager.createSession('agent-1', { jobId: 'job-1', label: 'tests' });
      expect(manager.getSessionByLabel('job-1', 'server')).toBeUndefined();
    });

    it('returns the session matching jobId + label', () => {
      const id = manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      const found = manager.getSessionByLabel('job-1', 'server');
      expect(found?.id).toBe(id);
    });

    it('filters by jobId — same label, different job is not returned', () => {
      manager.createSession('agent-1', { jobId: 'job-A', label: 'server' });
      const idB = manager.createSession('agent-1', { jobId: 'job-B', label: 'server' });
      const found = manager.getSessionByLabel('job-B', 'server');
      expect(found?.id).toBe(idB);
    });

    it('returns the most recently created session when multiple match', async () => {
      manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      await new Promise(r => setTimeout(r, 5));
      const newer = manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      const found = manager.getSessionByLabel('job-1', 'server');
      expect(found?.id).toBe(newer);
    });

    it('ignores sessions whose pty has exited', () => {
      const dead = manager.createSession('agent-1', { jobId: 'job-1', label: 'server' });
      manager.close(dead);
      expect(manager.getSessionByLabel('job-1', 'server')).toBeUndefined();
    });
  });

  describe('screen snapshot of a TUI session', () => {
    const ALT_SCREEN_ENTER = '\x1b[?1049h';
    const ALT_SCREEN_LEAVE = '\x1b[?1049l';

    it('shows the normal screen again once the TUI has left the alternate screen', async () => {
      const sessionId = manager.createSession('agent_tui', {
        cols: 40,
        rows: 5,
        initialScrollback: 'pre\r\n' + ALT_SCREEN_ENTER + 'tui content' + ALT_SCREEN_LEAVE + 'post-tui',
      });

      const snapshot = (await manager.getScreenSnapshot(sessionId))!;
      expect(snapshot.data).toContain('pre');
      expect(snapshot.data).toContain('post-tui');
      expect(snapshot.data).not.toContain('tui content');
      expect(snapshot.data).not.toContain(ALT_SCREEN_ENTER);
    });

    it("includes the restored history of a session recreated after a restart, but not its dead TUI's screen", async () => {
      const sessionId = manager.createSession('agent_restored', {
        cols: 40,
        rows: 5,
        initialScrollback: 'history line\r\n' + ALT_SCREEN_ENTER + '\x1b[Hframe of a killed TUI',
      });

      const snapshot = (await manager.getScreenSnapshot(sessionId))!;
      expect(snapshot.data).toContain('history line');
      expect(snapshot.data).not.toContain('frame of a killed TUI');
      expect(snapshot.data).not.toContain(ALT_SCREEN_ENTER);
    });
  });

  describe('getVisibleScreen', () => {
    const ALT_SCREEN_ENTER = '\x1b[?1049h';
    const ALT_SCREEN_LEAVE = '\x1b[?1049l';

    it('returns ANSI-stripped current frame for alt-screen TUI session', () => {
      const mgr = new TerminalSessionManager({} as any);
      const session: any = {
        outputBuffer:
          ALT_SCREEN_ENTER +
          'old frame 1\x1b[H' +
          'old frame 2\x1b[H' +
          '\x1b[31m\x1b[1m? Continue?\x1b[0m Y/n ❯ ',
        cleanLog: 'irrelevant',
        hasRestoredScrollback: false,
      };
      (mgr as any).sessions.set('s1', session);

      const visible = mgr.getVisibleScreen('s1');
      expect(visible).toContain('? Continue?');
      expect(visible).toContain('Y/n ❯');
      expect(visible).not.toContain('\x1b[');     // ANSI stripped
      expect(visible).not.toContain('old frame'); // older frames excluded
    });

    it('returns last 50 non-empty cleanLog lines for normal-screen session', () => {
      const mgr = new TerminalSessionManager({} as any);
      const lines = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
      const session: any = {
        outputBuffer: 'no alt screen in buffer\n$ ls\nfile1\nfile2',
        cleanLog: lines,
        hasRestoredScrollback: false,
      };
      (mgr as any).sessions.set('s2', session);

      const visible = mgr.getVisibleScreen('s2');
      expect(visible).not.toBeNull();
      const visibleLines = visible!.split('\n');
      expect(visibleLines).toHaveLength(50);
      expect(visibleLines[0]).toBe('line 30');
      expect(visibleLines[49]).toBe('line 79');
    });

    it('filters empty lines from cleanLog fallback before slicing to 50', () => {
      const mgr = new TerminalSessionManager({} as any);
      const cleanLog = ['a', '', '  ', 'b', '\t', 'c'].join('\n');
      const session: any = {
        outputBuffer: 'no alt-screen here',
        cleanLog,
        hasRestoredScrollback: false,
      };
      (mgr as any).sessions.set('s3', session);

      const visible = mgr.getVisibleScreen('s3');
      expect(visible).toBe('a\nb\nc');
    });

    it('returns null for unknown session id', () => {
      const mgr = new TerminalSessionManager({} as any);
      expect(mgr.getVisibleScreen('nonexistent')).toBeNull();
    });

    it('returns the alt-screen frame even when cleanLog is empty', () => {
      const mgr = new TerminalSessionManager({} as any);
      const session: any = {
        outputBuffer: ALT_SCREEN_ENTER + '\x1b[Hjust the frame',
        cleanLog: '',
        hasRestoredScrollback: false,
      };
      (mgr as any).sessions.set('s4', session);

      expect(mgr.getVisibleScreen('s4')).toBe('just the frame');
    });
  });
});
