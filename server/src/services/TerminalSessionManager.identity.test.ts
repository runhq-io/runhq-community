import { describe, it, expect, vi } from 'vitest';
import { TerminalSessionManager } from './TerminalSessionManager.js';
import type { IPty } from 'node-pty';

function stubPty(): IPty {
  return {
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {}, resize() {}, kill() {}, pause() {}, resume() {},
    pid: 123, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

function managerCapturingEnv(extra: Partial<ConstructorParameters<typeof TerminalSessionManager>[0]> = {}) {
  let captured: Record<string, string> = {};
  const ptySpawn = vi.fn((_file, _args, opts) => {
    captured = opts.env as Record<string, string>;
    return stubPty();
  });
  const mgr = new TerminalSessionManager({ ptySpawn, ...extra });
  return { mgr, getEnv: () => captured, ptySpawn };
}

describe('TerminalSessionManager git identity injection', () => {
  it('injects GIT_AUTHOR (human) + GIT_COMMITTER (Claude) for a job whose owner resolves', () => {
    const { mgr, getEnv } = managerCapturingEnv({
      getJobOwnerUserId: () => 'u1',
      resolveGitIdentity: (id) => (id === 'u1' ? { name: 'Jordan', email: 'jordan@example.com' } : null),
    });
    mgr.createSession('agent1', { jobId: 'job1' });
    const env = getEnv();
    expect(env.GIT_AUTHOR_NAME).toBe('Jordan');
    expect(env.GIT_AUTHOR_EMAIL).toBe('jordan@example.com');
    expect(env.GIT_COMMITTER_NAME).toBe('Claude');
    expect(env.GIT_COMMITTER_EMAIL).toBe('noreply@anthropic.com');
  });

  it('resolves identity from options.userId when there is no job', () => {
    const { mgr, getEnv } = managerCapturingEnv({
      resolveGitIdentity: (id) => (id === 'u2' ? { name: 'Sam', email: 'sam@example.com' } : null),
    });
    mgr.createSession('agent1', { userId: 'u2' });
    expect(getEnv().GIT_AUTHOR_NAME).toBe('Sam');
    expect(getEnv().GIT_COMMITTER_NAME).toBe('Claude');
  });

  it('injects no GIT_* identity when the owner cannot be resolved', () => {
    const { mgr, getEnv } = managerCapturingEnv({
      getJobOwnerUserId: () => null,
      resolveGitIdentity: () => null,
    });
    mgr.createSession('agent1', { jobId: 'jobX' });
    const env = getEnv();
    expect(env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(env.GIT_COMMITTER_NAME).toBeUndefined();
  });

  it('injects per-job readiness env for job terminals', () => {
    const { mgr, getEnv } = managerCapturingEnv({
      extraEnv: {
        RUNHQ_READY_TOKEN: 'server-wide-token',
      },
      getJobEnv: (jobId) => ({
        RUNHQ_JOB_ID: jobId,
        RUNHQ_READY_TOKEN: 'scoped-token',
      }),
    });
    mgr.createSession('agent1', { jobId: 'job_ready' });
    const env = getEnv();
    expect(env.RUNHQ_JOB_ID).toBe('job_ready');
    expect(env.RUNHQ_READY_TOKEN).toBe('scoped-token');
  });
});

describe('TerminalSessionManager usage attribution (coderUsageAttribution.ts)', () => {
  it('a terminal that is not a job\'s says so on every model call a `claude` run there makes', () => {
    const { mgr, getEnv } = managerCapturingEnv({ extraEnv: { ANTHROPIC_CUSTOM_HEADERS: 'X-Team: blue' } });
    mgr.createSession('agent1', {});
    expect(getEnv().ANTHROPIC_CUSTOM_HEADERS).toBe('X-Team: blue\nX-Call-Source: terminal');
  });

  it('a job\'s terminal carries its job\'s attribution, not the terminal\'s', () => {
    const { mgr, getEnv } = managerCapturingEnv({
      getJobEnv: () => ({ ANTHROPIC_CUSTOM_HEADERS: 'X-Call-Source: job\nX-Job-Id: job_1' }),
    });
    mgr.createSession('agent1', { jobId: 'job_1' });
    expect(getEnv().ANTHROPIC_CUSTOM_HEADERS).toBe('X-Call-Source: job\nX-Job-Id: job_1');
  });
});
