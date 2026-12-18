import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TerminalSessionManager, type TerminalSessionState } from './TerminalSessionManager.js';
import type { IPty } from 'node-pty';

function stubPty(): IPty {
  return {
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {}, resize() {}, kill() {}, pause() {}, resume() {},
    pid: 123, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

const idle = () => new Map();
const managers: TerminalSessionManager[] = [];
const dirs: string[] = [];

function manager(dataDir?: string) {
  const mgr = new TerminalSessionManager({ ptySpawn: () => stubPty(), stateProbe: idle, stateProbeIntervalMs: 60_000, dataDir });
  managers.push(mgr);
  return mgr;
}

afterEach(() => {
  for (const m of managers.splice(0)) m.closeAll();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('TerminalSessionManager tab titles', () => {
  it('starts with no title and carries the one it is given in its state', () => {
    const mgr = manager();
    const plain = mgr.createSession('agent1', { jobId: 'job1' });
    const named = mgr.createSession('agent1', { jobId: 'job1', title: '  api server ' });
    expect(mgr.getState(plain)?.title).toBeNull();
    expect(mgr.getState(named)?.title).toBe('api server');
  });

  it('names a tab without touching its label, and announces the change', () => {
    const mgr = manager();
    const id = mgr.createSession('agent1', { jobId: 'job1', label: 'terminal_chat' });
    const announced: Array<[string, TerminalSessionState]> = [];
    mgr.on('state', (sid: string, st: TerminalSessionState) => announced.push([sid, st]));

    expect(mgr.setTitle(id, 'reviewer')).toBe(true);

    expect(mgr.getSession(id)?.title).toBe('reviewer');
    expect(mgr.getSession(id)?.label).toBe('terminal_chat');
    expect(mgr.getSessionByLabel('job1', 'terminal_chat')?.id).toBe(id);
    expect(announced).toEqual([[id, expect.objectContaining({ title: 'reviewer' })]]);
  });

  it('clears the name with null or blank, and stays quiet when nothing changes', () => {
    const mgr = manager();
    const id = mgr.createSession('agent1', { title: 'tests' });
    const announced: TerminalSessionState[] = [];
    mgr.on('state', (_sid: string, st: TerminalSessionState) => announced.push(st));

    mgr.setTitle(id, 'tests');
    expect(announced).toHaveLength(0);

    mgr.setTitle(id, '   ');
    expect(mgr.getSession(id)?.title).toBeNull();
    mgr.setTitle(id, null);
    expect(announced.map((s) => s.title)).toEqual([null]);
  });

  it('reports an unknown session', () => {
    expect(manager().setTitle('nope', 'x')).toBe(false);
  });

  it('persists the name with the job scrollback so a restart restores it', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsm-title-'));
    dirs.push(dataDir);
    const mgr = manager(dataDir);
    const a = mgr.createSession('agent1', { jobId: 'job1', label: 'terminal_chat' });
    mgr.createSession('agent1', { jobId: 'job1', label: 'terminal_1' });
    mgr.setTitle(a, 'claude reviewer');
    mgr.prepareShutdown();

    const restored = manager(dataDir).loadPersistedSessions('job1');
    expect(restored?.map((e) => [e.label, e.title])).toEqual([
      ['terminal_chat', 'claude reviewer'],
      ['terminal_1', null],
    ]);
  });

  it('reads manifests written before tabs had names as untitled', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsm-title-'));
    dirs.push(dataDir);
    const jobDir = path.join(dataDir, 'terminal-scrollback', 'job1');
    fs.mkdirSync(jobDir, { recursive: true });
    fs.writeFileSync(path.join(jobDir, 'manifest.json'), JSON.stringify([{ label: 'terminal_chat', cwd: '/tmp' }]));

    expect(manager(dataDir).loadPersistedSessions('job1')).toEqual([
      { label: 'terminal_chat', title: null, cwd: '/tmp', scrollback: '' },
    ]);
  });
});
