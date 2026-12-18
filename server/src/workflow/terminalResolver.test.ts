import { describe, it, expect, vi } from 'vitest';
import { makeTerminalSessionResolver } from './terminalResolver.js';

function makeFakeManager() {
  const sessions = new Map<string, { id: string; jobId: string; label: string; createdAt: number }>();
  let counter = 0;
  return {
    sessions,
    getSessionByLabel: vi.fn((jobId: string, label: string) => {
      const matches = [...sessions.values()].filter(s => s.jobId === jobId && s.label === label);
      matches.sort((a, b) => b.createdAt - a.createdAt);
      return matches[0];
    }),
    createSession: vi.fn((agentId: string, opts: { jobId: string; label: string }) => {
      counter += 1;
      const id = `s-${counter}`;
      sessions.set(id, { id, jobId: opts.jobId, label: opts.label, createdAt: Date.now() + counter });
      return id;
    }),
    write: vi.fn(),
  };
}

describe('TerminalSessionResolver', () => {
  it('returns existing session when one matches the label', async () => {
    const mgr = makeFakeManager();
    mgr.sessions.set('s-existing', { id: 's-existing', jobId: 'job-1', label: 'server', createdAt: 1 });

    const resolver = makeTerminalSessionResolver({
      sessionManager: mgr as any,
      agentForJob: () => 'agent-1',
      defaultCwdForJob: () => '/home/runner',
    });

    const result = await resolver.resolveOrCreate('job-1', 'server');
    expect(result).toEqual({ sessionId: 's-existing', created: false });
    expect(mgr.createSession).not.toHaveBeenCalled();
  });

  it('creates a new session when no live match exists', async () => {
    const mgr = makeFakeManager();
    const resolver = makeTerminalSessionResolver({
      sessionManager: mgr as any,
      agentForJob: () => 'agent-1',
      defaultCwdForJob: () => '/home/runner',
    });

    const result = await resolver.resolveOrCreate('job-1', 'server');
    expect(result.created).toBe(true);
    expect(result.sessionId).toBe('s-1');
    expect(mgr.createSession).toHaveBeenCalledWith('agent-1', expect.objectContaining({
      label: 'server',
      jobId: 'job-1',
      cwd: '/home/runner',
      source: 'workflow:auto-create',
    }));
  });

  it('serializes concurrent calls with the same (jobId, label) — only one create', async () => {
    const mgr = makeFakeManager();
    const resolver = makeTerminalSessionResolver({
      sessionManager: mgr as any,
      agentForJob: () => 'agent-1',
      defaultCwdForJob: () => '/home/runner',
    });

    const [r1, r2, r3] = await Promise.all([
      resolver.resolveOrCreate('job-1', 'tests'),
      resolver.resolveOrCreate('job-1', 'tests'),
      resolver.resolveOrCreate('job-1', 'tests'),
    ]);
    expect(mgr.createSession).toHaveBeenCalledTimes(1);
    expect([r1.created, r2.created, r3.created].filter(Boolean).length).toBe(1);
    expect(new Set([r1.sessionId, r2.sessionId, r3.sessionId]).size).toBe(1);
  });

  it('throws if no agent is associated with the job', async () => {
    const mgr = makeFakeManager();
    const resolver = makeTerminalSessionResolver({
      sessionManager: mgr as any,
      agentForJob: () => undefined,
      defaultCwdForJob: () => '/home/runner',
    });

    await expect(resolver.resolveOrCreate('job-ghost', 'server')).rejects.toThrow(/no agent/i);
  });
});
