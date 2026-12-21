import { describe, it, expect, vi } from 'vitest';
import { JobCodexSessionService } from './JobCodexSessionService.js';

const THREAD = '0e000004-0000-7000-8000-000000000000';

function harness(opts: { launchMode?: 'chat' | 'terminal'; pinned?: string | null; live?: boolean; coderModel?: string | null } = {}) {
  type Fake = { id: string; jobId: string | null; terminalId: string | null; threadId: string | null; turns: number; onThread?: (id: string) => void; onThreadDropped?: (id: string) => void };
  const sessions = new Map<string, Fake>();
  let n = 0;
  const written: Array<[string, string]> = [];
  // The manager's own notion of "this session holds a conversation": a thread,
  // or a turn it has been handed (which will mint one).
  const info = (s: Fake) => ({ ...s, hasConversation: s.threadId !== null || s.turns > 0 });
  const manager = {
    liveForJob: (jobId: string) => { const s = [...sessions.values()].find((x) => x.jobId === jobId); return s ? info(s) : undefined; },
    getSession: (id: string) => { const s = sessions.get(id); return s ? info(s) : undefined; },
    createSession: vi.fn((_agentId: string, options: { jobId?: string; terminalId?: string; resumeThreadId?: string; onThread?: (id: string) => void; onThreadDropped?: (id: string) => void }) => {
      const id = `codex-${++n}`;
      sessions.set(id, { id, jobId: options.jobId ?? null, terminalId: options.terminalId ?? null, threadId: options.resumeThreadId ?? null, turns: 0, onThread: options.onThread, onThreadDropped: options.onThreadDropped });
      return id;
    }),
    write: vi.fn((id: string, content: string) => { written.push([id, content]); sessions.get(id)!.turns++; return true; }),
  };
  const store = { resolve: vi.fn(() => opts.pinned ?? null), pin: vi.fn(() => true), unpin: vi.fn(() => true) };
  const emit = vi.fn();
  const svc = new JobCodexSessionService({
    jobs: { get: () => ({ coderLaunchMode: opts.launchMode ?? 'chat', coderModel: opts.coderModel ?? null }) },
    manager: manager as never,
    events: { emit },
    sessions: store,
    jobEnv: () => ({ RUNHQ_JOB_ID: 'job_1' }),
  });
  return { svc, manager, store, emit, written, sessions };
}

const args = { jobId: 'job_1', agentId: 'chan_1', terminalId: 'term-1', taskId: 'task_1', cwd: '/w', prompt: 'do the ticket' };

describe('JobCodexSessionService', () => {
  it('starts a fresh thread on the ticket and pins it to the task when codex names it', async () => {
    const h = harness();
    const result = await h.svc.launch(args);
    expect(result).toEqual({ instanceId: 'codex-1', resumed: false, submitted: true });
    expect(h.manager.createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({
      cwd: '/w', terminalId: 'term-1', jobId: 'job_1', label: 'Codex',
      env: { RUNHQ_JOB_ID: 'job_1', RUNHQ_AGENT_ID: 'chan_1' },
    }));
    expect(h.written).toEqual([['codex-1', 'do the ticket']]);
    expect(h.emit).toHaveBeenCalledWith('instance:created', 'chan_1', expect.objectContaining({
      instanceId: 'codex-1', modalityType: 'claude-code', label: 'Codex',
      state: expect.objectContaining({ coder: 'codex', kind: 'process', terminalId: 'term-1', resumed: false }),
    }));
    // The thread codex mints is the task's: the PTY kickoff resumes it from the same store.
    h.sessions.get('codex-1')!.onThread!(THREAD);
    expect(h.store.pin).toHaveBeenCalledWith('task_1', THREAD);
  });

  it('un-pins a thread codex abandoned for want of a sign-in, so a later launch sends the ticket again', async () => {
    const h = harness();
    await h.svc.launch(args);
    h.sessions.get('codex-1')!.onThread!(THREAD);
    h.sessions.get('codex-1')!.onThreadDropped!(THREAD);
    expect(h.store.unpin).toHaveBeenCalledWith('task_1', THREAD);
  });

  it('starts a new thread on the model picked in New job', async () => {
    const h = harness({ coderModel: 'gpt-6-astra' });
    await h.svc.launch(args);
    expect(h.manager.createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({ model: 'gpt-6-astra' }));
  });

  it('a resumed thread stays on the model picked in New job — every turn states its model, so a resume naming none would state Default', async () => {
    const h = harness({ coderModel: 'gpt-6-astra', pinned: THREAD });
    await h.svc.launch(args);
    expect(h.manager.createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({ resumeThreadId: THREAD, model: 'gpt-6-astra' }));
  });

  it('resumes the task\'s pinned thread without re-sending the ticket', async () => {
    const h = harness({ pinned: THREAD });
    const result = await h.svc.launch(args);
    expect(result).toEqual({ instanceId: 'codex-1', resumed: true, submitted: false });
    expect(h.manager.createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({ resumeThreadId: THREAD }));
    expect(h.written).toEqual([]);
  });

  it('is idempotent: a rerun reattaches to the live session', async () => {
    const h = harness();
    await h.svc.launch(args);
    const again = await h.svc.launch(args);
    expect(again).toEqual({ instanceId: 'codex-1', resumed: true, submitted: false });
    expect(h.manager.createSession).toHaveBeenCalledTimes(1);
  });

  it('delivers a live message to the job\'s session, reviving it on the thread when it is gone', async () => {
    const h = harness();
    expect(h.svc.deliverToLiveOwner('job_1', 'hi')).toBeNull();
    const id = await h.svc.resumeAndDeliver({ ...args, content: 'carry on' });
    expect(id).toBe('codex-1');
    expect(h.written).toEqual([['codex-1', 'carry on']]);
    expect(h.svc.deliverToLiveOwner('job_1', 'and this')).toBe('codex-1');
  });

  /**
   * The race behind "switched to Codex, Run did nothing" (ticket-e0000035):
   * the Formatted view opens the job's Codex chat the moment the pane offers
   * it, which can be BEFORE the run's launch gets there. That session has no
   * thread and has never been handed a turn — it is not a conversation yet.
   * Treating it as "already the job's coder" skipped the ticket, and every
   * later Run reattached to the same empty session.
   */
  it('sends the ticket into a job session the pane opened first, which holds no conversation yet', async () => {
    const h = harness();
    const opened = await h.svc.open(args);
    expect(opened).toEqual({ instanceId: 'codex-1', created: true });
    expect(h.written).toEqual([]);
    const result = await h.svc.launch(args);
    expect(result).toEqual({ instanceId: 'codex-1', resumed: false, submitted: true });
    expect(h.written).toEqual([['codex-1', 'do the ticket']]);
    expect(h.manager.createSession).toHaveBeenCalledTimes(1);
  });

  it('does not re-send the ticket into a pane session the person has already written in', async () => {
    const h = harness();
    await h.svc.open(args);
    h.manager.write('codex-1', 'my own words first');
    const result = await h.svc.launch(args);
    expect(result).toEqual({ instanceId: 'codex-1', resumed: true, submitted: false });
    expect(h.written).toEqual([['codex-1', 'my own words first']]);
  });

  /**
   * The other order of the same race: the launch's session exists (and is
   * running the ticket), then a pane opens the job's chat. It must be shown
   * THAT session — a second job-bound session showed an empty "New Codex
   * conversation" while the work ran unseen, and anything typed there ran a
   * second Codex on the same task.
   */
  it('opens the job\'s live session for a pane rather than a second one', async () => {
    const h = harness();
    await h.svc.launch(args);
    const opened = await h.svc.open(args);
    expect(opened).toEqual({ instanceId: 'codex-1', created: false });
    expect(h.manager.createSession).toHaveBeenCalledTimes(1);
  });

  it('a pane open and a launch racing each other make one session, and the ticket is sent once', async () => {
    const h = harness();
    const [opened, launched] = await Promise.all([h.svc.open(args), h.svc.launch(args)]);
    expect(opened).toEqual({ instanceId: 'codex-1', created: expect.any(Boolean) });
    expect(launched).toEqual({ instanceId: 'codex-1', resumed: false, submitted: true });
    expect(h.manager.createSession).toHaveBeenCalledTimes(1);
    expect(h.written).toEqual([['codex-1', 'do the ticket']]);
  });

  it('a pane opens the job\'s session with the job\'s own environment, on the task\'s pinned thread', async () => {
    const h = harness({ pinned: THREAD });
    await h.svc.open(args);
    expect(h.manager.createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({
      jobId: 'job_1', terminalId: 'term-1', resumeThreadId: THREAD,
      env: { RUNHQ_JOB_ID: 'job_1', RUNHQ_AGENT_ID: 'chan_1' },
    }));
  });

  it('will not hand a pane on another terminal the job\'s session', async () => {
    const h = harness();
    await h.svc.launch(args);
    expect(await h.svc.open({ ...args, terminalId: 'term-2' })).toEqual({ busy: 'codex-1' });
    expect(h.manager.createSession).toHaveBeenCalledTimes(1);
  });

  it('refuses a job that was not created for the chat', async () => {
    const h = harness({ launchMode: 'terminal' });
    await expect(h.svc.launch(args)).rejects.toThrow(/unavailable/);
    expect(await h.svc.resumeAndDeliver({ ...args, content: 'x' })).toBeNull();
  });
});
