/**
 * `resumeKickoffStart` — the durable rebuild of a job start that the admission
 * queue was holding when the server restarted (ticket e0100008).
 *
 * These tests pin the three dispatch branches (design loop / workflow takeover /
 * legacy runner), the restart-specific auth stance, and the guards that route a
 * no-longer-startable job back to the controller's fail-loud path.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeKickoffResumer, resumeKickoffStart, type KickoffStartPayload, type ResumeKickoffDeps } from './resumeKickoffStart.js';

vi.mock('../workflow/jobKickoff.js', () => ({ routeJobKickoff: vi.fn() }));
vi.mock('../workflow/modifyWorkflow.js', () => ({ shouldWorkflowTakeOver: vi.fn() }));

import { routeJobKickoff } from '../workflow/jobKickoff.js';
import { shouldWorkflowTakeOver } from '../workflow/modifyWorkflow.js';

/** The chat terminal's folder: resume creates a missing one, so it must be somewhere this test may write. */
const CWD = path.join(mkdtempSync(path.join(tmpdir(), 'runhq-resume-kickoff-')), 'w');

const JOB = 'job-1';
const CHAN = 'chan-1';

function payload(over: Partial<KickoffStartPayload> = {}): KickoffStartPayload {
  return {
    agentId: 'agent-1',
    projectId: 'proj-1',
    channelId: CHAN,
    objective: 'ship it',
    senderId: 'user-1',
    senderName: 'Ada',
    autoStart: true,
    terminal: null,
    ...over,
  };
}

function makeDeps(over: Partial<ResumeKickoffDeps> = {}) {
  const jobService = {
    updateStatus: vi.fn((id: string, status: string) => ({ id, status })),
    get: vi.fn((id: string) => ({ id, startedByUserId: 'user-1' })),
  };
  const channelService = {
    get: vi.fn(() => ({ id: CHAN })),
    addConversationMessage: vi.fn(() => ({ id: 'seeded-msg-id' })),
    deleteMessage: vi.fn(() => true),
  };
  const eventBus = { emit: vi.fn() };
  const agentRunner = {
    run: vi.fn(async () => {}),
    getLatestAuthToken: vi.fn(() => 'cached-token'),
  };
  const triggerRouter = { fireJobStarted: vi.fn(async (): Promise<string | null> => 'run-1') };
  const workflowSvc = { getJobWorkflow: vi.fn(() => ({ definition: {} })) };

  const deps = {
    jobService, channelService, eventBus, serverId: 'srv-1',
    agentRunner, triggerRouter, workflowSvc,
    agentConversationService: {} as any,
    ...over,
  } as unknown as ResumeKickoffDeps;

  return { deps, jobService, channelService, eventBus, agentRunner, triggerRouter, workflowSvc };
}

beforeEach(() => {
  vi.mocked(routeJobKickoff).mockReset().mockResolvedValue({ routedToDesign: false });
  vi.mocked(shouldWorkflowTakeOver).mockReset().mockReturnValue(false);
});

describe('resumeKickoffStart', () => {
  it('hands the objective to the design loop and leaves the job idle', async () => {
    vi.mocked(routeJobKickoff).mockResolvedValue({ routedToDesign: true });
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(routeJobKickoff).toHaveBeenCalledWith(expect.objectContaining({
      jobId: JOB, channelId: CHAN, objective: 'ship it',
      userId: 'user-1', userName: 'Ada',
      // The design loop runs under the service token, not a dead request token.
      authToken: undefined,
    }));
    // The design loop's runCloser spawns the run later — never pre-mark 'working'.
    expect(h.jobService.updateStatus).not.toHaveBeenCalled();
    expect(h.agentRunner.run).not.toHaveBeenCalled();
  });

  it('falls back to the legacy runner with the cached token and marks the job working', async () => {
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.agentRunner.run).toHaveBeenCalledWith(
      CHAN, 'ship it', 'cached-token', { senderId: 'user-1', senderName: 'Ada' }, { jobId: JOB });
    expect(h.jobService.updateStatus).toHaveBeenCalledWith(JOB, 'working');
  });

  it('re-inspects the graph: a built pipeline takes over and owns the start', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.triggerRouter.fireJobStarted).toHaveBeenCalledWith({ jobId: JOB, agentId: 'agent-1', authToken: undefined, actingUserId: 'user-1' });
    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith(
      CHAN, 'user', 'ship it', { senderId: 'user-1', senderName: 'Ada' });
    expect(h.jobService.updateStatus).toHaveBeenCalledWith(JOB, 'working');
    // Workflow owns the start; the legacy runner must not also fire.
    expect(h.agentRunner.run).not.toHaveBeenCalled();
    expect(routeJobKickoff).not.toHaveBeenCalled();
  });

  it('workflow takeover is recomputed at resume, not replayed from queue time', async () => {
    // The agent's graph was built while the job sat in the queue.
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();

    // Payload still says autoStart (captured when the graph was an unbuilt seed).
    await resumeKickoffStart(h.deps, JOB, payload({ autoStart: true }));

    expect(h.triggerRouter.fireJobStarted).toHaveBeenCalled();
    expect(h.agentRunner.run).not.toHaveBeenCalled();
  });

  // Codex review finding #3. The live JobCreator path awaits fireJobStarted and,
  // if it throws or reports no job-started trigger, falls through to the legacy
  // runner so the job still makes progress. Without that, a restart-resumed job
  // whose workflow run fails to create is left marked 'working' forever with
  // nothing actually running.
  it('falls back to the legacy runner when fireJobStarted throws', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();
    h.triggerRouter.fireJobStarted.mockRejectedValue(new Error('engine down'));

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.agentRunner.run).toHaveBeenCalledWith(
      CHAN, 'ship it', expect.anything(), { senderId: 'user-1', senderName: 'Ada' }, { jobId: JOB });
  });

  // Codex re-review, round 3. The task row must be PERSISTED before the engine
  // is fired: `enqueue` schedules `executeSteps` before it returns, and
  // ChatLogBroadcaster persists `workflow.run.started` as a system chat row as
  // soon as that runs — so firing first can give "Run started" a lower `seq`
  // than the user's own task.
  it('persists the task BEFORE firing so no workflow row can outrank it', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload());

    const seedOrder = h.channelService.addConversationMessage.mock.invocationCallOrder[0];
    const fireOrder = h.triggerRouter.fireJobStarted.mock.invocationCallOrder[0];
    expect(seedOrder).toBeLessThan(fireOrder);
    expect(h.jobService.updateStatus).toHaveBeenCalledWith(JOB, 'working');
    expect(h.agentRunner.run).not.toHaveBeenCalled();
  });

  // ...but the seed is only BROADCAST once the workflow has actually taken over,
  // so a rolled-back seed is never shown to a client.
  it('broadcasts the seeded task only after the workflow takes over', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload());

    const broadcast = h.eventBus.emit.mock.calls.filter(
      (c: unknown[]) => c[0] === 'agent:message');
    expect(broadcast).toHaveLength(1);
    const fireOrder = h.triggerRouter.fireJobStarted.mock.invocationCallOrder[0];
    const emitOrder = h.eventBus.emit.mock.invocationCallOrder.at(-1)!;
    expect(emitOrder).toBeGreaterThan(fireOrder);
  });

  // On the fallback the engine never scheduled executeSteps (every enqueue throw
  // happens before that), so the speculative seed is the ONLY trace — roll it
  // back, or ToolLoopRunner loads it as `existingMessages` and ToolAgentLoop
  // restores it and appends the task AGAIN, making the model read it twice.
  it('rolls back the speculative seed on the fallback so the task lands exactly once', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();
    h.triggerRouter.fireJobStarted.mockRejectedValue(new Error('MAX_ACTIVE_RUNS_PER_SERVER reached'));

    await resumeKickoffStart(h.deps, JOB, payload());

    // The seeded row is deleted...
    expect(h.channelService.deleteMessage).toHaveBeenCalledWith('seeded-msg-id');
    // ...it was never broadcast...
    expect(h.eventBus.emit.mock.calls.filter((c: unknown[]) => c[0] === 'agent:message')).toHaveLength(0);
    // ...and agentRunner.run persists + broadcasts the task itself, exactly once.
    expect(h.agentRunner.run).toHaveBeenCalledWith(
      CHAN, 'ship it', expect.anything(), expect.anything(),
      expect.not.objectContaining({ hideUserMessage: true }));
  });

  it('falls back to the legacy runner when no job-started trigger exists (null runId)', async () => {
    vi.mocked(shouldWorkflowTakeOver).mockReturnValue(true);
    const h = makeDeps();
    h.triggerRouter.fireJobStarted.mockResolvedValue(null);

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.agentRunner.run).toHaveBeenCalled();
  });

  // Codex review finding #4. `getLatestAuthToken()` returns a token cached from
  // ANY user, so preferring it would run Alice's resumed job under whatever
  // bearer happened to be cached (e.g. Bob's). Mirror the workflow subsystem's
  // resolver: the configured SERVICE token wins.
  it('prefers the configured service token over any cached user bearer', async () => {
    const h = makeDeps({ config: { workflowsServiceAuthToken: 'service-token' } as any });

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.agentRunner.run).toHaveBeenCalledWith(
      CHAN, 'ship it', 'service-token', expect.anything(), expect.anything());
    expect(h.agentRunner.getLatestAuthToken).not.toHaveBeenCalled();
  });

  // Codex re-review. `getEnvOptional` only guards undefined, so an env var set
  // but left blank (WORKFLOWS_SERVICE_AUTH_TOKEN=) yields '' — and `??` would
  // happily prefer that empty string over a working cached token, sending an
  // unauthenticated call that 401s while the job is still marked 'working'.
  it('treats a blank service token as absent, not as a valid token', async () => {
    const h = makeDeps({ config: { workflowsServiceAuthToken: '' } as any });

    await resumeKickoffStart(h.deps, JOB, payload());

    expect(h.agentRunner.run).toHaveBeenCalledWith(
      CHAN, 'ship it', 'cached-token', expect.anything(), expect.anything());
  });

  it('with auto-start off it only persists the task message', async () => {
    const h = makeDeps();

    await resumeKickoffStart(h.deps, JOB, payload({ autoStart: false }));

    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith(
      CHAN, 'user', 'ship it', { senderId: 'user-1', senderName: 'Ada' });
    expect(h.agentRunner.run).not.toHaveBeenCalled();
    expect(routeJobKickoff).not.toHaveBeenCalled();
    expect(h.jobService.updateStatus).not.toHaveBeenCalled();
  });

  it('re-opens a fresh PTY for a terminal agent — the old session died with the process', async () => {
    vi.useFakeTimers();
    const terminalManager = {
      // Nothing from the previous process survives, so the lookup misses.
      getSessionByLabel: vi.fn(() => undefined),
      createSession: vi.fn(() => 'sess-new'),
      getSession: vi.fn(() => ({ label: 'terminal_chat', cwd: CWD })),
      write: vi.fn(),
    };
    const h = makeDeps({ terminalManager: terminalManager as any });

    await resumeKickoffStart(h.deps, JOB, payload({
      autoStart: false,
      terminal: { cwd: CWD, command: 'claude --resume', delayMs: 500 },
    }));

    expect(terminalManager.createSession).toHaveBeenCalledWith(CHAN, expect.objectContaining({ cwd: CWD, jobId: JOB }));
    expect(terminalManager.write).not.toHaveBeenCalled(); // still inside the stagger delay
    vi.advanceTimersByTime(500);
    expect(terminalManager.write).toHaveBeenCalledWith('sess-new', 'claude --resume\r');
    vi.useRealTimers();
  });

  it('a failing terminal launch does not abort the rest of the start', async () => {
    const terminalManager = {
      getSessionByLabel: vi.fn(() => { throw new Error('pty subsystem down'); }),
    };
    const h = makeDeps({ terminalManager: terminalManager as any });

    await resumeKickoffStart(h.deps, JOB, payload({
      terminal: { cwd: CWD, command: 'claude', delayMs: 0 },
    }));

    expect(h.agentRunner.run).toHaveBeenCalled();
  });
});

describe('makeKickoffResumer', () => {
  it('returns a thunk that is NOT run at rehydration time', () => {
    const h = makeDeps();
    const thunk = makeKickoffResumer(h.deps)({ jobId: JOB, payload: payload() });

    expect(thunk).toBeTypeOf('function');
    // Rehydration only rebuilds — the release loop decides when it runs.
    expect(routeJobKickoff).not.toHaveBeenCalled();
    expect(h.agentRunner.run).not.toHaveBeenCalled();
  });

  it('declines (fail-loud) when the backing channel is gone', () => {
    const h = makeDeps();
    h.channelService.get.mockReturnValue(null as any);

    expect(makeKickoffResumer(h.deps)({ jobId: JOB, payload: payload() })).toBeNull();
  });

  it('declines on a payload that is not a kickoff payload', () => {
    const h = makeDeps();
    const resumer = makeKickoffResumer(h.deps);

    expect(resumer({ jobId: JOB, payload: undefined })).toBeNull();
    expect(resumer({ jobId: JOB, payload: { channelId: '' } })).toBeNull();
    expect(resumer({ jobId: JOB, payload: 'nonsense' })).toBeNull();
  });
});
