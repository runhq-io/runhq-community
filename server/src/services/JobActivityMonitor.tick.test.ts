/**
 * What one monitor tick costs at the dogfood workspace's scale — 82 tracked
 * jobs, 79 live terminals, a few of them holding a 512 KB TUI history — with
 * the REAL JobService (in-memory SQLite) and the REAL TerminalSessionManager
 * (fake PTYs), and `coderChats.forJob` shaped exactly as server.ts wires it
 * (a `jobService.get` + a session lookup per call).
 *
 * The monitor runs this every 3 s for as long as the server lives, so what it
 * does per tick for jobs whose terminals produced NOTHING since the last tick
 * is pure overhead: CPU profiles of the live server put `JobService.get`
 * (Drizzle query building per call) at 3.4–7.2 s per minute, almost all of it
 * from here, before this test existed.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { TerminalSessionManager } from './TerminalSessionManager.js';
import { JobActivityMonitor, type CoderChatActivity } from './JobActivityMonitor.js';

type DataHandler = (data: string) => void;
function fakePty(pid: number, sinks: Map<number, DataHandler>): IPty {
  return {
    onData: (h: DataHandler) => { sinks.set(pid, h); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write() {}, kill() {}, pause() {}, resume() {}, resize() {},
    pid, cols: 120, rows: 30, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

const JOBS = 82;
const TERMINALS = 79;
const BUSY_TERMINALS = 4;
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('JobActivityMonitor — one tick at workspace scale', () => {
  let terminalManager: TerminalSessionManager;
  let monitor: JobActivityMonitor;
  afterEach(() => { monitor?.stop(); terminalManager?.closeAll(); closeDb(); });

  it('does not re-read jobs, re-scan sessions or re-strip idle screens for every job on every tick', async () => {
    initDb({ path: ':memory:' });
    const jobService = new JobService(getDb());
    const getSpy = vi.spyOn(jobService, 'get');

    const sinks = new Map<number, DataHandler>(); let pid = 1000;
    terminalManager = new TerminalSessionManager({ defaultCwd: process.cwd(), ptySpawn: vi.fn(() => fakePty(pid++, sinks)) });
    const visibleSpy = vi.spyOn(terminalManager, 'getVisibleScreen');
    const byJobSpy = vi.spyOn(terminalManager, 'getSessionsByJob');

    const jobIds: string[] = [];
    for (let i = 0; i < JOBS; i++) {
      const job = jobService.create({ agentId: `agent_${i}`, projectId: 'proj', command: `job ${i}` } as any, 'srv_test');
      jobIds.push(job.id);
    }
    // 79 terminals spread over the jobs; the first few carry a Claude-Code-sized history.
    const sessionIds: string[] = [];
    for (let i = 0; i < TERMINALS; i++) {
      const id = terminalManager.createSession(`agent_${i % JOBS}`, { jobId: jobIds[i % JOBS], label: 'terminal_1' });
      sessionIds.push(id);
    }
    const frame = (n: number) => `\x1b[H\x1b[2K● Working… (${n}s · ${n}k tokens)\r\n` + 'x'.repeat(200) + '\r\n';
    for (let i = 0; i < BUSY_TERMINALS; i++) {
      const s = terminalManager.getSession(sessionIds[i])!;
      let history = ''; let n = 0; while (history.length < 512 * 1024) history += frame(n++);
      s.outputBuffer = history; // what the real sessions hold
      s.cleanLog = 'x'.repeat(50 * 1024);
    }
    for (let i = BUSY_TERMINALS; i < TERMINALS; i++) {
      const s = terminalManager.getSession(sessionIds[i])!;
      s.outputBuffer = '$ ls\r\nREADME.md\r\n$ ';
      s.cleanLog = '$ ls\nREADME.md\n$ ';
    }

    // server.ts's coderChats.forJob: a chat-session lookup for the channel, and a
    // job read only when that channel has a live chat process (one job here).
    const chatSessions = new Map<string, CoderChatActivity>([[`agent_0`, { lastOutputAt: Date.now(), inFlight: true, openQuestions: [], transcriptTail: '' } as any]]);
    let forJobCalls = 0;
    const coderChats = { forJob: (jobId: string, channelId?: string | null) => { forJobCalls++; const channel = channelId ?? jobService.get(jobId)?.agentId ?? null; if (!channel || !chatSessions.has(channel)) return null; const job = jobService.get(jobId); return job ? chatSessions.get(channel) ?? null : null; } };

    const computeSpy = vi.spyOn(terminalManager as any, 'computeVisibleScreen');
    monitor = new JobActivityMonitor({ terminalManager, jobService, coderChats, onStatusChange: vi.fn() });
    jobIds.forEach((id, i) => monitor.track(id, `agent_${i}`));
    await tick(20);

    const evaluate = () => (monitor as any).evaluate();
    // Warm one tick (first-time work is allowed to be full price), then measure.
    evaluate();
    getSpy.mockClear(); visibleSpy.mockClear(); byJobSpy.mockClear(); computeSpy.mockClear(); forJobCalls = 0;

    const TICKS = 10;
    const t0 = performance.now();
    for (let i = 0; i < TICKS; i++) evaluate();
    const perTickMs = (performance.now() - t0) / TICKS;
    const perTick = { jobGets: getSpy.mock.calls.length / TICKS, forJob: forJobCalls / TICKS, screenStrips: computeSpy.mock.calls.length / TICKS, sessionScans: byJobSpy.mock.calls.length / TICKS };
    console.log(`[tick @ ${JOBS} jobs / ${TERMINALS} terminals] ${perTickMs.toFixed(1)} ms per tick; per tick:`, perTick);

    // Nothing changed between these ticks, so the monitor has no reason to
    // read a job row more than once per job, to scan the session table more
    // than once, or to strip the same idle screen again.
    expect(perTick.forJob).toBe(JOBS); // once per job, not three times
    expect(perTick.jobGets).toBeLessThanOrEqual(1); // only the job whose channel has a live chat process
    expect(perTick.sessionScans).toBe(0); // one index per tick instead of a table scan per lookup
    expect(perTick.screenStrips).toBe(0); // nothing was written since the warm tick — every screen is memoised
  });
});
