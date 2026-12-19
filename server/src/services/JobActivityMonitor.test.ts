import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { JobActivityMonitor, type CoderChatActivity, type JobActivityMonitorDeps, type StallContext } from './JobActivityMonitor.js';
import { assessStall } from './StallAssessor.js';
import { postAgentChatStatusLine } from './agentChatStatusLine.js';

/**
 * Helper to create mock terminal session data.
 */
function mockTerminalSession(overrides: Partial<{
  id: string;
  label: string;
  lastOutputAt: number;
  jobId: string;
}> = {}) {
  return {
    id: overrides.id || 'session-1',
    label: overrides.label || 'terminal_1',
    lastOutputAt: overrides.lastOutputAt || 0,
    jobId: overrides.jobId || 'job-1',
  };
}


/**
 * The real TerminalSessionManager answers the monitor's per-tick lookups from
 * one grouped index; give every mock the same surface, delegating to whatever
 * per-job behaviour the test scripted.
 */
function terminalManagerMock(mock: Record<string, any>) {
  return {
    ...mock,
    getSessionsGroupedByJob: () => ({ get: (jobId: string) => mock.getSessionsByJob(jobId) }),
  } as any;
}

/**
 * Helper to create mock deps for JobActivityMonitor.
 */
function createMockDeps(overrides: Partial<JobActivityMonitorDeps> = {}): JobActivityMonitorDeps {
  return {
    terminalManager: terminalManagerMock({
      getSessionsByJob: vi.fn().mockReturnValue([]),
      getVisibleScreen: vi.fn().mockReturnValue(''),
    }),
    jobService: {} as any,
    onStatusChange: vi.fn(),
    ...overrides,
  };
}

describe('JobActivityMonitor', () => {
  let monitor: JobActivityMonitor | undefined;
  let deps: JobActivityMonitorDeps;

  afterEach(() => {
    monitor?.stop();
  });

  describe('gatherContext + real assessStall pipeline', () => {
    // Deterministic-shortcut and Haiku-path behavior is exhaustively covered in
    // StallAssessor.test.ts. These tests cover only the WIRING between
    // gatherContext and assessStall — i.e., that the truncated, slimmed
    // StallContext that the monitor builds is still usable by the real
    // assessStall function downstream.

    it('a long question-ending assistant message survives gatherContext and triggers the deterministic shortcut', async () => {
      // Regression for the "monitoring degraded" bug: gatherContext used to
      // slice chat content as .slice(0, 200), chopping the trailing '?' off
      // long replies. The deterministic shortcut then missed, Haiku was
      // called, failed 3 times, and the monitor flipped to needs_help with
      // the generic degraded summary. Fix: tail-slice in gatherContext +
      // testable assessStall. This is the end-to-end pipeline test.
      const filler = 'Some long preamble describing the situation. '.repeat(20);
      const longQuestion = `${filler}Want me to run scripts/apply-server-changes.sh to hot-deploy?`;
      expect(longQuestion.length).toBeGreaterThan(500);

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        getConversationMessages: vi.fn().mockReturnValue([
          { role: 'user', content: 'go ahead' },
          { role: 'assistant', content: longQuestion, metadata: { costCents: 0.01 } },
        ]),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      const state = (monitor as any).state.get('job-1');
      const ctx = (monitor as any).gatherContext('job-1', state);

      // Pipe the real-shape StallContext through the REAL assessStall.
      const callHaiku = vi.fn();
      const result = await assessStall(
        {
          callHaiku,
          jobService: { get: vi.fn().mockReturnValue(null) },
          agentService: { get: vi.fn().mockReturnValue(null) },
        },
        'job-1',
        ctx,
      );

      expect(result.status).toBe('needs_help');
      expect(result.reason).toContain('question mark');
      // The summary surfaces the real question, not "monitoring degraded".
      expect(result.summary).not.toContain('monitoring degraded');
      // Haiku never got called — the deterministic path fired.
      expect(callHaiku).not.toHaveBeenCalled();
    });
  });

  describe('a job whose coder is a Claude Code chat process (coderLaunchMode: chat)', () => {
    // Regression: every chat-launched job logged
    // "is 'working' but has no activity (mostRecentAt=0), transitioning to
    // idle" seconds after launch. The monitor polls terminals and the agent
    // chat; a stream-json coder shows up in neither, so its work was invisible.
    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }
    function coderChat(activity: Partial<CoderChatActivity>) {
      const current: CoderChatActivity = { lastOutputAt: 0, inFlight: false, backgroundAgents: 0, openQuestions: [], lastToolCallAt: 0, recentTurns: [], ...activity };
      return { current, deps: { forJob: vi.fn((jobId: string) => (jobId === 'job-1' ? current : null)) } };
    }

    it('stays working while the coder streams, instead of dropping to idle for lack of a terminal', () => {
      const chat = coderChat({ lastOutputAt: Date.now(), inFlight: true });
      const onStatusChange = vi.fn();
      deps = createMockDeps({ onStatusChange, coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
      expect(onStatusChange).not.toHaveBeenCalledWith('job-1', 'idle', expect.anything(), expect.anything(), expect.anything());
    });

    it('becomes working from idle on the coder\'s output, attributed to the chat', () => {
      const chat = coderChat({ lastOutputAt: Date.now() });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
    });

    it('keeps working through a silent tool call while the turn is in flight, without a stall assessment', async () => {
      // A long `pnpm test` inside the coder's turn emits nothing for minutes;
      // the stream still says the turn has not ended.
      const chat = coderChat({ lastOutputAt: Date.now() - 25_000, inFlight: true });
      const assessStall = vi.fn();
      deps = createMockDeps({ coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      await flushPromises();

      expect(monitor.getStatus('job-1').status).toBe('working');
      expect(assessStall).not.toHaveBeenCalled();
    });

    it('keeps working while a subagent it launched runs on after the turn ended, without a stall assessment', async () => {
      // Reported: the Formatted view showed the subagent at work above the
      // composer while the Jobs list showed needs_help / done. The turn that
      // launched a background Agent ends at once (`result`), and the stream is
      // silent while the subagent works — to the monitor that read as a
      // finished turn gone quiet, which the stall assessor classified.
      const chat = coderChat({
        lastOutputAt: Date.now() - 25_000,
        inFlight: false,
        backgroundAgents: 1,
        recentTurns: [{ role: 'assistant', content: 'Launched a subagent to research this.' }],
      });
      const assessStall = vi.fn().mockResolvedValue({ status: 'completed', summary: 'Done', reason: 'test' });
      const onStatusChange = vi.fn();
      deps = createMockDeps({ onStatusChange, coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      await flushPromises();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
      expect(assessStall).not.toHaveBeenCalled();
    });

    it('recovers to working from an inferred needs_help while a subagent is running', () => {
      const chat = coderChat({ lastOutputAt: Date.now() - 25_000, backgroundAgents: 1 });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      // The state the report describes: the stall assessor already guessed needs_help.
      Object.assign((monitor as any).state.get('job-1'), { currentStatus: 'needs_help', terminalStateAuthoritative: false });

      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('recovers to working when the person retries after the assessor guessed needs_help, with the server\'s job:change echo wired', async () => {
      // Regression: a turn failed on an
      // expired sign-in, the stall assessor read that and guessed needs_help
      // ("OAuth authentication failed…"). The person signed in and typed "try
      // again"; the coder worked for minutes while the Jobs list kept the
      // needs-help icon. The guess was written to the job row, and server.ts
      // feeds every row update back through reconcile() → syncStatus(), which
      // took the monitor's OWN write for an external authority's and locked it.
      const chat = coderChat({
        lastOutputAt: Date.now() - 25_000,
        inFlight: false,
        recentTurns: [{ role: 'assistant', content: 'API Error: 401 — OAuth authentication failed.' }],
      });
      const assessStall = vi.fn().mockResolvedValue({ status: 'needs_help', summary: 'OAuth authentication failed, needs credential refresh or retry', reason: 'test' });
      // Production wiring: onStatusChange writes the row and emits job:change
      // synchronously, whose 'updated' handler reconciles the monitor.
      const onStatusChange = vi.fn((jobId: string, status: string, summary: string | null) => {
        monitor!.reconcile({ id: jobId, channelId: 'channel-1', status: status as any, statusSummary: summary, archivedAt: null });
      });
      deps = createMockDeps({ onStatusChange, coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      await flushPromises();
      expect(monitor.getStatus('job-1').status).toBe('needs_help');

      // "try again": a new turn is running in the coder's chat.
      chat.current.inFlight = true;
      chat.current.lastOutputAt = Date.now();
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
    });

    it('keeps a guessed needs_help a guess when its echo arrives late, or another row update repeats it', async () => {
      // The echo need not be synchronous for the guess to stay a guess, and a
      // rename / pin / last_seen write re-sends the row's status just the same.
      const chat = coderChat({ lastOutputAt: Date.now() - 25_000, inFlight: false });
      const assessStall = vi.fn().mockResolvedValue({ status: 'needs_help', summary: 'Waiting on sign-in', reason: 'test' });
      const echo = (status: string, summary: string | null) =>
        monitor!.reconcile({ id: 'job-1', channelId: 'channel-1', status: status as any, statusSummary: summary, archivedAt: null });
      const onStatusChange = vi.fn((_jobId: string, status: string, summary: string | null) => {
        queueMicrotask(() => echo(status, summary));
      });
      deps = createMockDeps({ onStatusChange, coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      await flushPromises();
      expect(monitor.getStatus('job-1').status).toBe('needs_help');
      echo('needs_help', 'Waiting on sign-in'); // e.g. the job was pinned

      chat.current.inFlight = true;
      chat.current.lastOutputAt = Date.now();
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
    });

    it('discards an assessment that resolves after the person started a new turn, however quiet the turn has been', async () => {
      // The timeline behind the case above: the assessment of the quiet
      // after one turn was still in flight when "try again" started the next;
      // it resolved 24s into that turn, inside a 40s silent tool call. The
      // stale-result check looked only at output recency (>20s ago, so "no
      // activity resumed") and applied needs_help to a coder that was working.
      const chat = coderChat({ lastOutputAt: Date.now() - 25_000, inFlight: false });
      let resolveAssessment!: (r: { status: 'needs_help'; summary: string; reason: string }) => void;
      const assessStall = vi.fn(() => new Promise<any>((resolve) => { resolveAssessment = resolve; }));
      deps = createMockDeps({ coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      expect(assessStall).toHaveBeenCalledTimes(1);

      // The new turn: in flight, and silent for longer than the expiry window.
      chat.current.inFlight = true;
      resolveAssessment({ status: 'needs_help', summary: 'OAuth authentication failed', reason: 'test' });
      await flushPromises();

      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('still holds a needs_help an external authority wrote while the coder\'s turn runs on', () => {
      const chat = coderChat({ lastOutputAt: Date.now(), inFlight: true });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.reconcile({ id: 'job-1', channelId: 'channel-1', status: 'needs_help', statusSummary: 'Set by the API', archivedAt: null });

      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('needs_help');
    });

    // Regression: the coder ran
    // `runhq ready-for-review` partway through a turn, then went on building
    // the desktop app in that same turn — dozens of tool calls over minutes —
    // while the sidebar showed the job done. The ready-for-review latch held
    // `completed` against everything the chat stream said.
    it('goes back to working when the coder starts a tool call after declaring the job done', () => {
      const declaredAt = Date.now();
      const chat = coderChat({ lastOutputAt: declaredAt, inFlight: true, lastToolCallAt: declaredAt - 1_000 });
      const onStatusChange = vi.fn();
      deps = createMockDeps({ onStatusChange, coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.reconcile({ id: 'job-1', channelId: 'channel-1', status: 'completed', statusSummary: 'Ready for review', archivedAt: null });

      // The ready-for-review call itself, and the reply after it: still done.
      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1').status).toBe('completed');

      chat.current.lastToolCallAt = Date.now() + 1;
      chat.current.lastOutputAt = chat.current.lastToolCallAt;
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
      expect(onStatusChange).toHaveBeenLastCalledWith('job-1', 'working', null, 'chat', expect.stringContaining('after the job was declared completed'));
    });

    it('does the same for a done the agent declared through its job_status tool', () => {
      const chat = coderChat({ lastOutputAt: Date.now(), inFlight: true, lastToolCallAt: Date.now() - 1_000 });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.setStatusFromAgent('job-1', 'completed', 'All done');

      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1').status).toBe('completed');

      chat.current.lastToolCallAt = Date.now() + 1;
      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('keeps the declared done when the coder\'s last tool call came before it, however long the turn runs on', () => {
      const chat = coderChat({ lastOutputAt: Date.now(), inFlight: true, lastToolCallAt: Date.now() - 1_000 });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.reconcile({ id: 'job-1', channelId: 'channel-1', status: 'completed', statusSummary: 'Ready for review', archivedAt: null });

      chat.current.lastOutputAt = Date.now() + 5_000;
      (monitor as any).evaluate();
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('is needs_help while the coder is blocked on a question, and working again once it is answered', () => {
      const chat = coderChat({ lastOutputAt: Date.now() - 25_000, inFlight: true, openQuestions: ['Which colour scheme?'] });
      deps = createMockDeps({ coderChats: chat.deps });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1')).toMatchObject({ status: 'needs_help', summary: 'Which colour scheme?' });

      chat.current.openQuestions = [];
      chat.current.lastOutputAt = Date.now();
      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('assesses the silence after the turn ended, with the coder\'s own conversation as the context', async () => {
      const chat = coderChat({
        lastOutputAt: Date.now() - 25_000,
        inFlight: false,
        recentTurns: [
          { role: 'user', content: 'Fix the login redirect loop' },
          { role: 'assistant', content: 'Done — the redirect now honours the return path. Want me to open a PR?' },
        ],
      });
      const assessStall = vi.fn().mockResolvedValue({ status: 'needs_help', summary: 'Want me to open a PR?', reason: 'test' });
      deps = createMockDeps({ coderChats: chat.deps, assessStall });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      (monitor as any).evaluate();
      await flushPromises();

      expect(assessStall).toHaveBeenCalledTimes(1);
      const context = assessStall.mock.calls[0][1] as StallContext;
      expect(context.recentChat).toEqual([
        { role: 'user', content: 'Fix the login redirect loop' },
        { role: 'assistant', content: 'Done — the redirect now honours the return path. Want me to open a PR?' },
      ]);
      expect(monitor.getStatus('job-1').status).toBe('needs_help');
    });
  });

  describe('terminal-state recovery (authoritative vs inferred)', () => {
    /**
     * Bug reproduction:
     *
     * The `isAgentTerminalState` guard in evaluateJob (line ~308) prevents
     * recovery from 'completed'/'needs_help' on fresh terminal output. The
     * intent was to keep agent-declared terminal states
     * sticky despite tail-end terminal noise.
     *
     * BUT the guard also blocks recovery from MONITOR-INFERRED 'completed'
     * states (Haiku stall assessor returning 'completed', or its fallback
     * paths on parse error / call failure / no-assessStall). When Haiku
     * mis-classifies an actively-working agent as 'completed', subsequent
     * fresh terminal output never re-engages the monitor — the job stays
     * stuck on a green checkmark while the agent is clearly still working.
     *
     * Fix: distinguish authoritative terminal states (agent via job_status
     * tool, external HTTP authority via syncStatus) from inferred ones
     * (Haiku assessment outcomes). Hold authoritative; let inferred recover.
     */

    /**
     * Mocked terminal session whose lastOutputAt can be mutated between
     * evaluate() calls to simulate fresh output arriving.
     */
    function makeMutableTerminal(jobId: string) {
      return { id: 't1', label: 'terminal_1', lastOutputAt: 0, jobId };
    }

    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    it('recovers from monitor-inferred completed when fresh terminal output arrives', async () => {
      const term = makeMutableTerminal('job-1');
      const onStatusChange = vi.fn();
      const assessStall = vi.fn().mockResolvedValue({
        status: 'completed',
        summary: '',
        reason: 'haiku inferred completed (test)',
      });

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        onStatusChange,
        assessStall,
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      // Step 1: Job is actively working — set status to 'working' so
      // evaluateJob's silence branch (currentStatus === 'working') applies.
      monitor.syncStatus('job-1', 'working');

      // Step 2: Simulate >20s silence (WORKING_EXPIRY_MS = 20000) so
      // evaluator decides to triggerAssessment. Stale terminal output is
      // the only activity signal — no chat / tool activity to mask it.
      term.lastOutputAt = Date.now() - 25_000;
      // Manually invoke the private evaluator. The interval is started by
      // start(); for tests we drive it directly to avoid fake-timer setup.
      (monitor as any).evaluate();
      await flushPromises();

      expect(assessStall).toHaveBeenCalled();
      expect(monitor.getStatus('job-1').status).toBe('completed');

      // Step 3: Fresh terminal output arrives AFTER the cooldown baseline.
      // The transition to 'completed' set activityBaselineAt = now + 5000.
      // Use Date.now() + 6000 to clear that baseline.
      term.lastOutputAt = Date.now() + 6_000;

      (monitor as any).evaluate();

      // EXPECTED (after fix): inferred-completed recovers to 'working'
      // because there's no authoritative claim that the agent is done.
      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('keeps job completed when agent explicitly declared completed via job_status', async () => {
      const term = makeMutableTerminal('job-1');
      const onStatusChange = vi.fn();

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        onStatusChange,
        assessStall: vi.fn(),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      // Agent runs, then explicitly declares completed via job_status tool.
      monitor.syncStatus('job-1', 'working');
      term.lastOutputAt = Date.now();
      monitor.setStatusFromAgent('job-1', 'completed', 'task done');

      expect(monitor.getStatus('job-1').status).toBe('completed');

      // Tail-end terminal noise (Claude Code idle prompt, shell heartbeat)
      // arrives AFTER the cooldown.
      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();

      // Authoritative completed — must stay sticky on terminal noise.
      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('keeps job needs_help when agent explicitly declared via job_status', async () => {
      const term = makeMutableTerminal('job-1');
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'needs_help', 'waiting on user');

      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();

      // Authoritative needs_help — must stay sticky.
      expect(monitor.getStatus('job-1').status).toBe('needs_help');
    });

    it('keeps job completed when external authority (syncStatus) sets it', async () => {
      const term = makeMutableTerminal('job-1');
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      // External system (HTTP API closing the job) sets completed.
      // syncStatus is the channel for this — DB-backed authoritative state.
      monitor.syncStatus('job-1', 'completed', 'closed by user');

      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();

      // External authority — must stay sticky on terminal noise.
      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('stays in working when no assessStall provided (no silent fallback-completed)', async () => {
      // New contract (Task 4): no assessStall → triggerAssessment logs a
      // warning and returns without touching status — job stays 'working' so
      // the 3s poll can retry. The OLD behaviour (silently flip to 'completed')
      // was the bug this task fixes.
      const term = makeMutableTerminal('job-1');

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        // assessStall intentionally undefined to exercise the no-callback path
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      monitor.syncStatus('job-1', 'working');
      term.lastOutputAt = Date.now() - 25_000;

      (monitor as any).evaluate();
      // New contract: stays 'working', NOT 'completed'.
      expect(monitor.getStatus('job-1').status).toBe('working');

      // Fresh terminal output still correctly re-engages (sanity check).
      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();
      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('recovers from inferred completed when a tool starts (activeToolCount path)', async () => {
      // The activeToolCount > 0 path forces 'working' regardless of the
      // isAgentTerminalState guard. This test pins that behavior so we
      // don't regress the override when fixing the recovery path.
      const term = makeMutableTerminal('job-1');
      const assessStall = vi.fn().mockResolvedValue({
        status: 'completed',
        summary: '',
      });

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        assessStall,
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      monitor.syncStatus('job-1', 'working');
      term.lastOutputAt = Date.now() - 25_000;
      (monitor as any).evaluate();
      await flushPromises();

      expect(monitor.getStatus('job-1').status).toBe('completed');

      // A tool fires — activeToolCount > 0 forces 'working'.
      monitor.onToolStart('job-1', 'terminal_run');
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('working');
    });
  });

  describe('substantial-output reengagement (escape hatch on authoritative lock)', () => {
    /**
     * After the terminal-state guard and its follow-up, the authoritative-completed/needs_help lock
     * was correctly sticky against shell heartbeats — but it also held when
     * a terminal session under the same job was running an AI CLI (Claude
     * Code, codex, etc.), a long-running build, or a dev server. End users
     * saw every job stuck on a green checkmark even with obvious live
     * terminal work. The escape hatch checks PTY output volume in the rolling
     * 5s window — heartbeats stay below ~100 bytes, real work well above
     * 500 — and unlatches only on substantial activity.
     */

    function makeTerminal(overrides: Partial<{
      id: string;
      label: string;
      lastOutputAt: number;
      outputBytesInWindow: number;
      detectedCli: string | null;
      jobId: string;
    }> = {}) {
      return {
        id: overrides.id || 't1',
        label: overrides.label || 'terminal_1',
        lastOutputAt: overrides.lastOutputAt ?? 0,
        outputBytesInWindow: overrides.outputBytesInWindow ?? 0,
        detectedCli: overrides.detectedCli ?? null,
        jobId: overrides.jobId || 'job-1',
      };
    }

    it('recovers from authoritative-completed when terminal output volume is substantial', () => {
      const term = makeTerminal();
      const onStatusChange = vi.fn();
      // Genuine resumed work also CHANGES the visible screen — the escape hatch
      // requires both substantial byte volume AND a real visible-content change
      // so an idle AI-CLI footer redraw (high bytes, unchanged screen) can't
      // unlatch a completion. Start on a resting prompt; move to streaming text.
      const getVisibleScreen = vi.fn().mockReturnValue('> ');
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen,
        }),
        onStatusChange,
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'completed', 'task done');
      expect(monitor.getStatus('job-1').status).toBe('completed');

      // Claude Code streaming a reply inside the terminal: lots of bytes in
      // window AND genuinely new visible content (not a static footer redraw).
      getVisibleScreen.mockReturnValue('Sure — resuming: editing src/api/routes.ts to add the endpoint');
      term.lastOutputAt = Date.now() + 6_000;
      term.outputBytesInWindow = 5000;
      term.detectedCli = 'claude-code';
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('working');
      expect(monitor.getStatus('job-1').modality).toBe('terminal');
    });

    it('stays authoritative-completed on heartbeat-volume terminal output', () => {
      const term = makeTerminal();
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'completed', 'task done');

      // Tail-end heartbeat: blink, prompt redraw, occasional 1-byte chunk.
      term.lastOutputAt = Date.now() + 6_000;
      term.outputBytesInWindow = 32;
      (monitor as any).evaluate();

      // Below the substantial-output threshold — authoritative lock holds.
      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('recovers from authoritative-needs_help on substantial terminal output', () => {
      const term = makeTerminal();
      const getVisibleScreen = vi.fn().mockReturnValue('? waiting for your answer');
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen,
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'needs_help', 'waiting on user');
      expect(monitor.getStatus('job-1').status).toBe('needs_help');

      // User answered by typing a command in a terminal under the same job;
      // the resulting build / install / Claude-Code-resume produces sustained
      // PTY output AND genuinely new visible content. Re-engagement clears
      // needs_help.
      getVisibleScreen.mockReturnValue('$ npm run build\n> tsc -p . && vite build\nbuilding...');
      term.lastOutputAt = Date.now() + 6_000;
      term.outputBytesInWindow = 2048;
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('working');
    });

    it('onUserInput unlatches authoritative-completed on a single keystroke', () => {
      // The volume gate requires substantial PTY output to fire, but a user
      // typing a couple of characters in the terminal only produces ~20 bytes
      // of echo — well below any reasonable volume threshold. Surfacing the
      // terminal:write event directly through onUserInput gives us the strong
      // re-engagement signal without trying to tune the volume threshold low
      // enough to catch keystrokes (which would re-introduce false positives
      // from shell prompt heartbeats).
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'completed', 'task done');
      expect(monitor.getStatus('job-1').status).toBe('completed');

      monitor.onUserInput('job-1', 'terminal');

      expect(monitor.getStatus('job-1').status).toBe('working');
      expect(monitor.getStatus('job-1').modality).toBe('terminal');
    });

    it('onUserInput is a no-op for an untracked job', () => {
      deps = createMockDeps();
      monitor = new JobActivityMonitor(deps);
      // Never tracked — must not throw or fabricate state.
      expect(() => monitor!.onUserInput('nonexistent', 'terminal')).not.toThrow();
      expect(monitor.getStatus('nonexistent').status).toBe('idle');
    });

    it('does not recover when high byte count window is STALE (post-grace silence)', () => {
      // outputBytesInWindow is only reset on the next PTY chunk; a window
      // that hit 10KB an hour ago still reads as 10KB. The freshness gate
      // (lastOutputAt within WORKING_EXPIRY_MS) prevents this from
      // unlatching a long-quiet terminal.
      const term = makeTerminal();
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),

          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      monitor.setStatusFromAgent('job-1', 'completed', 'task done');

      // Stale output: high byte count but lastOutputAt is well past expiry.
      // isActive=false so we never reach the reengagement gate at all.
      term.lastOutputAt = Date.now() - 60_000;
      term.outputBytesInWindow = 10_000;
      (monitor as any).evaluate();

      expect(monitor.getStatus('job-1').status).toBe('completed');
    });
  });

  describe('assessment failure backoff', () => {
    function setupWorkingMonitor(assessStall: any) {
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_1', lastOutputAt: Date.now() - 30000 },
          ]),
          getVisibleScreen: vi.fn().mockReturnValue('output'),
        }),
        assessStall,
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'chan-1');
      // Drive the job into 'working' so triggerAssessment is reachable.
      (monitor as any).state.get('job-1').currentStatus = 'working';
      (monitor as any).state.get('job-1').lastChatOutputAt = Date.now() - 30000;
      return (monitor as any).state.get('job-1');
    }

    it('a single Haiku rejection keeps the job in working and increments the failure counter', async () => {
      const state = setupWorkingMonitor(vi.fn().mockRejectedValue(new Error('haiku unreachable')));
      await (monitor as any).triggerAssessment('job-1', state);
      await new Promise((r) => setTimeout(r, 10));

      expect(state.currentStatus).toBe('working');
      expect(state.assessmentFailureCount).toBe(1);
      // onStatusChange must NOT have been called with 'completed'
      const calls = (deps.onStatusChange as any).mock.calls;
      const completedCall = calls.find((c: any[]) => c[1] === 'completed');
      expect(completedCall).toBeUndefined();
    });

    it('three consecutive failures transition to needs_help with the degraded summary', async () => {
      const assessStall = vi.fn().mockRejectedValue(new Error('haiku unreachable'));
      const state = setupWorkingMonitor(assessStall);

      for (let i = 0; i < 3; i++) {
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(state.currentStatus).toBe('needs_help');
      expect(state.statusSummary).toBe('monitoring degraded — agent may need attention');
      expect(state.assessmentFailureCount).toBe(3);
    });

    it('a successful Haiku result after two failures resets the failure counter to zero', async () => {
      const assessStall = vi.fn()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValueOnce({ status: 'completed', summary: 'finished cleanly' });

      const state = setupWorkingMonitor(assessStall);

      for (let i = 0; i < 3; i++) {
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(state.currentStatus).toBe('completed');
      expect(state.assessmentFailureCount).toBe(0);
    });

    it('never silently transitions to completed when assessStall throws', async () => {
      const state = setupWorkingMonitor(vi.fn().mockRejectedValue(new Error('boom')));
      await (monitor as any).triggerAssessment('job-1', state);
      await new Promise((r) => setTimeout(r, 10));

      expect(state.currentStatus).not.toBe('completed');
    });

    it('after a degraded-needs_help backoff, genuinely fresh terminal activity recovers the job to working (inferred state, not authoritative)', async () => {
      const assessStall = vi.fn().mockRejectedValue(new Error('haiku unreachable'));
      const state = setupWorkingMonitor(assessStall);

      // Drive the job into the degraded needs_help state.
      for (let i = 0; i < 3; i++) {
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(state.currentStatus).toBe('needs_help');
      expect(state.statusSummary).toBe('monitoring degraded — agent may need attention');
      expect(state.terminalStateAuthoritative).toBe(false);

      // Now GENUINELY fresh terminal activity arrives — NEW visible content (the
      // agent resumed), not just heartbeat. The inferred state is recoverable:
      // the observable context changed, so the monitor re-engages to 'working'.
      // (Pure heartbeat — fresh bytes, unchanged screen — would correctly HOLD
      // needs_help; that anti-flap behaviour is pinned in its own suite.)
      (deps.terminalManager.getSessionsByJob as any).mockReturnValue([
        { id: 't1', label: 'terminal_1', lastOutputAt: Date.now() },
      ]);
      (deps.terminalManager.getVisibleScreen as any).mockReturnValue('resumed: applying the migration now');
      // Bypass the reactivation cooldown so the fresh output clears the baseline.
      state.activityBaselineAt = 0;
      (monitor as any).evaluateJob('job-1', state, Date.now());

      expect(state.currentStatus).toBe('working');
    });

    it('missing assessStall callback also stays in working (no silent completed)', async () => {
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        assessStall: undefined,
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1');
      const state = (monitor as any).state.get('job-1');
      state.currentStatus = 'working';

      (monitor as any).triggerAssessment('job-1', state);

      expect(state.currentStatus).toBe('working');
    });
  });

  describe('reflection injection into the active workflow loop', () => {
    function setupWorkingMonitor(assessStall: any, engine: any) {
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_1', lastOutputAt: Date.now() - 30000 },
          ]),
          getVisibleScreen: vi.fn().mockReturnValue('output'),
        }),
        assessStall,
        engine,
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'chan-1');
      const state = (monitor as any).state.get('job-1');
      state.currentStatus = 'working';
      state.lastChatOutputAt = Date.now() - 30000;
      return state;
    }

    it('injects [REFLECTION:STALL] into the active loop on stall, capped at 3 per job', async () => {
      const appended: Array<{ jobId: string; msg: string }> = [];
      const engine = {
        appendToActiveLoop: vi.fn((jobId: string, msg: string) => {
          appended.push({ jobId, msg });
          return true;
        }),
      };
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'agent appears stuck',
        reason: 'no output',
      });
      const state = setupWorkingMonitor(assessStall, engine);

      // Four stall detections on the same job. Each triggerAssessment resolves
      // to needs_help (a stall), which transitions status AND should inject a
      // [REFLECTION:STALL] message — but only up to the budget of 3.
      for (let i = 0; i < 4; i++) {
        // Reset to 'working' so the stall branch applies each iteration.
        state.currentStatus = 'working';
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(appended.length).toBe(3);
      expect(appended[0].jobId).toBe('job-1');
      expect(appended[0].msg).toMatch(/^\[REFLECTION:STALL\]/);
    });

    it('does not consume budget when there is no active loop (engine returns false)', async () => {
      const engine = {
        appendToActiveLoop: vi.fn().mockReturnValue(false),
      };
      const assessStall = vi.fn().mockResolvedValue({
        status: 'idle',
        summary: 'idle',
      });
      const state = setupWorkingMonitor(assessStall, engine);

      for (let i = 0; i < 5; i++) {
        state.currentStatus = 'working';
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }

      // Engine called every time (budget never consumed since inject failed),
      // but no budget was burned.
      expect(engine.appendToActiveLoop).toHaveBeenCalledTimes(5);
    });

    it('untrack clears the reflection budget so a re-tracked job starts fresh', async () => {
      const appended: string[] = [];
      const engine = {
        appendToActiveLoop: vi.fn((_jobId: string, msg: string) => {
          appended.push(msg);
          return true;
        }),
      };
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'stuck',
      });
      const state = setupWorkingMonitor(assessStall, engine);

      for (let i = 0; i < 3; i++) {
        state.currentStatus = 'working';
        await (monitor as any).triggerAssessment('job-1', state);
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(appended.length).toBe(3);

      monitor!.untrack('job-1');
      monitor!.track('job-1', 'chan-1');
      const fresh = (monitor as any).state.get('job-1');
      fresh.currentStatus = 'working';
      fresh.lastChatOutputAt = Date.now() - 30000;

      await (monitor as any).triggerAssessment('job-1', fresh);
      await new Promise((r) => setTimeout(r, 10));

      // Budget reset on untrack → a 4th injection now lands.
      expect(appended.length).toBe(4);
    });
  });

  describe('gatherContext uses visible screen + detectedCli', () => {
    it('passes the result of getVisibleScreen as terminalSnapshot.lastLines (not cleanLog)', async () => {
      let captured: StallContext | undefined;
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_1', lastOutputAt: 0, detectedCli: 'claude' },
          ]),

          getVisibleScreen: vi.fn().mockReturnValue('? Do you want to continue? Y/n ❯'),
        }),
        assessStall: vi.fn().mockImplementation(async (_jobId, ctx) => {
          captured = ctx;
          return { status: 'needs_help', summary: 'waiting' };
        }),
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'chan-1');
      // Force the monitor into a stall by manually triggering an assessment.
      await (monitor as any).triggerAssessment('job-1', (monitor as any).state.get('job-1'));
      await new Promise((r) => setTimeout(r, 10));

      expect(captured).toBeDefined();
      expect(captured!.terminalSnapshots).toHaveLength(1);
      expect(captured!.terminalSnapshots[0].lastLines).toBe('? Do you want to continue? Y/n ❯');
      expect(captured!.terminalSnapshots[0].detectedCli).toBe('claude');
    });

    it('uses null detectedCli when the terminal session has none set', async () => {
      let captured: StallContext | undefined;
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_1', lastOutputAt: 0 },
          ]),

          getVisibleScreen: vi.fn().mockReturnValue('$ ls\nfile1\nfile2'),
        }),
        assessStall: vi.fn().mockImplementation(async (_jobId, ctx) => {
          captured = ctx;
          return { status: 'completed', summary: 'done' };
        }),
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'chan-1');
      await (monitor as any).triggerAssessment('job-1', (monitor as any).state.get('job-1'));
      await new Promise((r) => setTimeout(r, 10));

      expect(captured!.terminalSnapshots[0].detectedCli).toBeNull();
    });
  });

  describe('change-quiescence trigger (visible-screen content based)', () => {
    // Regression: a TUI keeps emitting
    // heartbeat bytes (spinner / token counter / cursor blink), so
    // `lastOutputAt` is always fresh and the byte-silence trigger never
    // fires. But the VISIBLE screen text (normalised — digit runs collapsed)
    // has stopped changing because the agent posted its question and is
    // now waiting. The change-quiescence trigger watches the normalised
    // visible content; once 20s pass without a real change, it asks Haiku.

    function setupActiveTUIMonitor(assessStall: any, visibleScreen = '? Pick an option [1-6] ❯ ') {
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          // Active terminal — output 1s ago, would normally suppress
          // byte-silence assessment.
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_chat', lastOutputAt: Date.now() - 1000, detectedCli: 'claude' },
          ]),
          getVisibleScreen: vi.fn().mockReturnValue(visibleScreen),
        }),
        assessStall,
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'chan-1');
      const state = (monitor as any).state.get('job-1');
      state.currentStatus = 'working';
      state.lastChatOutputAt = Date.now() - 1000;
      return state;
    }

    it('treats spinner-only changes (digit ticks) as no-change so the quiescence timer keeps running', async () => {
      const assessStall = vi.fn().mockResolvedValue({ status: 'needs_help', summary: 'waiting' });
      const state = setupActiveTUIMonitor(assessStall, 'Cooking... (3m 8s · 7.7k tokens · thought for 7s)');
      // Prime the fingerprint via one evaluation.
      (monitor as any).evaluateJob('job-1', state, Date.now() - 25000);
      const firstFingerprint = state.contextFingerprint;
      // Now the visible screen "changes" but only the spinner timer.
      (deps.terminalManager.getVisibleScreen as any).mockReturnValue('Cooking... (3m 9s · 7.8k tokens · thought for 7s)');
      (monitor as any).evaluateJob('job-1', state, Date.now() - 22000);

      // Fingerprint should be IDENTICAL after digit normalisation.
      expect(state.contextFingerprint).toBe(firstFingerprint);
    });

    it('DOES trigger assessment 20s after the screen stops changing, even with an active TUI', async () => {
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'Interactive prompt awaiting selection',
      });
      const state = setupActiveTUIMonitor(assessStall);
      // First poll: registers initial fingerprint, sets lastChangeAt.
      const t0 = Date.now() - 25000;
      (monitor as any).evaluateJob('job-1', state, t0);
      expect(assessStall).not.toHaveBeenCalled();
      expect(state.contextFingerprint).not.toBe('');

      // Second poll, 25s later: screen still the same → quiescence exceeded.
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await new Promise((r) => setTimeout(r, 20));

      expect(assessStall).toHaveBeenCalledTimes(1);
      expect(state.currentStatus).toBe('needs_help');
    });

    it('does NOT trigger when the visible screen recently changed (real progress in last 20s)', async () => {
      const assessStall = vi.fn().mockResolvedValue({ status: 'completed', summary: 'done' });
      const state = setupActiveTUIMonitor(assessStall, 'Running tests... 41/100 passed');
      (monitor as any).evaluateJob('job-1', state, Date.now() - 25000);
      // 25s later, screen has new content (different test counter — note
      // digit normalisation collapses 41 and 73 to the same N, but the
      // surrounding text changed).
      (deps.terminalManager.getVisibleScreen as any).mockReturnValue(
        'Running tests... 73/100 passed\nLatest failure: src/foo.test.ts',
      );
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await new Promise((r) => setTimeout(r, 10));

      // Real text-level change → fingerprint moved → quiescence resets.
      expect(assessStall).not.toHaveBeenCalled();
    });

    it('a new chat message resets the quiescence timer (chat is a real change signal)', async () => {
      const assessStall = vi.fn().mockResolvedValue({ status: 'completed', summary: 'done' });
      const state = setupActiveTUIMonitor(assessStall);
      (monitor as any).evaluateJob('job-1', state, Date.now() - 25000);
      const firstChange = state.lastChangeAt;
      // 25s of silence elapses, BUT a chat message just landed.
      state.lastChatOutputAt = Date.now() - 100;
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await new Promise((r) => setTimeout(r, 10));

      // Chat-output update should have shifted the fingerprint and reset
      // lastChangeAt — no assessment fired this cycle.
      expect(assessStall).not.toHaveBeenCalled();
      expect(state.lastChangeAt).toBeGreaterThan(firstChange);
    });

    it('fires AT MOST ONCE while the fingerprint stays unchanged (no per-poll re-fire)', async () => {
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'Interactive prompt',
      });
      const state = setupActiveTUIMonitor(assessStall);
      // Prime.
      (monitor as any).evaluateJob('job-1', state, Date.now() - 30000);
      // Trigger once.
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await new Promise((r) => setTimeout(r, 20));
      const firstCallCount = assessStall.mock.calls.length;
      expect(firstCallCount).toBe(1);

      // Three more polls, same fingerprint — must NOT re-fire.
      for (let i = 0; i < 3; i++) {
        // currentStatus may have moved to needs_help after the first assessment;
        // reset it to working so the guard still applies in this loop iteration.
        state.currentStatus = 'working';
        (monitor as any).evaluateJob('job-1', state, Date.now() + (i + 1) * 1000);
        await new Promise((r) => setTimeout(r, 10));
      }

      expect(assessStall.mock.calls.length).toBe(firstCallCount);
    });

    it('does NOT trigger change-quiescence for non-working states (idle, completed, needs_help)', async () => {
      const assessStall = vi.fn().mockResolvedValue({ status: 'completed', summary: 'done' });
      const state = setupActiveTUIMonitor(assessStall);
      (monitor as any).evaluateJob('job-1', state, Date.now() - 30000);

      for (const status of ['idle', 'completed', 'needs_help'] as const) {
        state.currentStatus = status;
        state.assessedForCurrentFingerprint = false;
        (monitor as any).evaluateJob('job-1', state, Date.now());
        await new Promise((r) => setTimeout(r, 5));
      }

      expect(assessStall).not.toHaveBeenCalled();
    });
  });

  describe('running-declared job blocked on the user (deterministic override of a live heartbeat)', () => {
    /**
     * Regression: the agent declared the job `running` with
     * an intent summary ("Agent making Cache-Control fix and pushing to be"),
     * then asked the user a blocking question ("...I won't change it without
     * your go") and yielded its turn. The sidebar kept showing
     * `running` + the stale intent summary for up to the 5-minute heartbeat,
     * because:
     *   - the change-quiescence trigger only fired for `working` jobs, and
     *   - even when assessed, results were only applied to a `running` job
     *     once its heartbeat had expired.
     *
     * Both gates exist to stop a flaky Haiku guess from flapping a
     * legitimately-quiet dev server off `running`. They must NOT block the
     * deterministic, hard-evidence signal that the agent asked the user a
     * question (askUser / ask_choice / a trailing '?') — a real background
     * process never produces that. Deterministic `needs_help` overrides a
     * live heartbeat; Haiku stays heartbeat-gated.
     */

    /** Real assessStall wired with a Haiku stub, exposed in the monitor's
     *  dependency shape. callHaiku throws by default so any test that reaches
     *  the LLM path fails loudly instead of silently passing. */
    function realAssess(callHaiku = vi.fn().mockRejectedValue(new Error('Haiku must not be called on the deterministic path'))) {
      return (jobId: string, ctx: StallContext) =>
        assessStall(
          {
            callHaiku,
            jobService: { get: vi.fn().mockReturnValue(null) },
            agentService: { get: vi.fn().mockReturnValue(null) },
          },
          jobId,
          ctx,
        );
    }

    function flush() {
      return new Promise((r) => setTimeout(r, 20));
    }

    it('flips a running-declared job to needs_help when the agent asked the user a question, without waiting for heartbeat expiry', async () => {
      const onStatusChange = vi.fn();
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        onStatusChange,
        assessStall: realAssess(),
        getConversationMessages: vi.fn().mockReturnValue([
          { role: 'user', content: 'fix the cache thing' },
          {
            role: 'assistant',
            content:
              'Want me to make that Cache-Control fix on be master and push so you can deploy it? I won’t change it without your go.',
            metadata: {
              askUser: {
                question: 'Want me to make that Cache-Control fix on be master and push?',
              },
            },
          },
        ]),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      // Agent declares the job running with an intent summary and a fresh
      // 5-minute heartbeat — exactly the screenshot's starting state.
      monitor.setStatusFromAgent('job-1', 'running', 'Agent making Cache-Control fix and pushing to be');
      expect(monitor.getStatus('job-1').status).toBe('running');
      const state = (monitor as any).state.get('job-1');
      // Heartbeat is live (far from expiry) — this is the load-bearing
      // condition: the OLD code only re-evaluated a running job once the
      // heartbeat expired.
      expect(state.heartbeatExpiresAt).toBeGreaterThan(Date.now() + 200_000);

      // No tool/chat activity in the last 20s: the agent yielded its turn
      // after asking. lastChatOutputAt is stale so the fingerprint is stable
      // and isActive=false (the genuine quiescent state).
      state.lastChatOutputAt = Date.now() - 60_000;

      // Poll 1 (25s ago): primes the context fingerprint + lastChangeAt.
      (monitor as any).evaluateJob('job-1', state, Date.now() - 25_000);
      expect(monitor.getStatus('job-1').status).toBe('running');

      // Poll 2 (now): fingerprint unchanged for 25s → change-quiescence must
      // fire even though status is `running`; the deterministic askUser
      // signal must override the still-live heartbeat.
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await flush();

      expect(monitor.getStatus('job-1').status).toBe('needs_help');
      // The stale intent summary is gone; the real question surfaces.
      expect(monitor.getStatus('job-1').summary).not.toContain('Cache-Control fix and pushing');
      expect(monitor.getStatus('job-1').summary).toContain('Cache-Control fix');
    });

    it('keeps a genuinely-running quiet process in running while the heartbeat is live (Haiku result does NOT override a live heartbeat)', async () => {
      // Regression guard: a real dev server that goes quiet has NO
      // askUser/choice/'?' in chat, so deterministicAssess returns null and
      // the pipeline falls to Haiku. Haiku saying "running" must not be
      // applied over a live heartbeat (that protection is the whole reason
      // the gates exist) — the job stays `running`, no flapping.
      const callHaiku = vi.fn().mockResolvedValue('{"status":"running","summary":"dev server still serving"}');
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([
            { id: 't1', label: 'terminal_1', lastOutputAt: Date.now() - 60_000, detectedCli: null },
          ]),
          getVisibleScreen: vi.fn().mockReturnValue('$ npm run dev\nlistening on :3000'),
        }),
        assessStall: realAssess(callHaiku),
        getConversationMessages: vi.fn().mockReturnValue([
          { role: 'user', content: 'start the dev server' },
          { role: 'assistant', content: 'Dev server is up on port 3000.' },
        ]),
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.setStatusFromAgent('job-1', 'running', 'dev server running');
      const state = (monitor as any).state.get('job-1');
      state.lastChatOutputAt = Date.now() - 60_000;

      (monitor as any).evaluateJob('job-1', state, Date.now() - 25_000);
      (monitor as any).evaluateJob('job-1', state, Date.now());
      await flush();

      // Heartbeat still live + only a fuzzy Haiku 'running' → no transition.
      expect(monitor.getStatus('job-1').status).toBe('running');
      expect(monitor.getStatus('job-1').summary).toBe('dev server running');
    });
  });

  describe('agent-chat spam (status-flap) — end-to-end with the real chat poster', () => {
    // Reproduction of an agent chat flooded with status lines. This wires the REAL
    // JobActivityMonitor to the REAL postAgentChatStatusLine exactly as
    // server.ts does (onStatusChange → poster), then drives the exact flap a
    // terminal-delegated agent produces: working → (silence, Haiku infers
    // needs_help) → (fresh terminal output recovers to working) → repeat.
    //
    // Before the fix this posted a chat bubble on EVERY transition
    // (working/needs_help/working/needs_help…). After the fix the chat must
    // receive a SINGLE needs_help line: working/idle never post, and because
    // they don't advance the dedup anchor, a working blip between two
    // needs_help assessments can't reopen the gate.

    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    it('a working↔needs_help flap collapses to ONE needs_help line (no working/idle spam)', async () => {
      const term = { id: 't1', label: 'terminal_1', lastOutputAt: 0, jobId: 'job-1' };

      // Capture what actually lands in the agent conversation.
      const posted: Array<{ content: string; status: string }> = [];
      const lastChatStatusByJob = new Map<string, string>();
      const channelService = {
        addConversationMessage: (
          _channelId: string,
          _role: 'user' | 'assistant' | 'system',
          content: string,
          metadata?: Record<string, unknown>,
        ) => {
          const status = (metadata?.jobStatusLine as { status: string } | undefined)?.status ?? '';
          posted.push({ content, status });
          return { id: `m_${posted.length}`, role: _role, content, metadata: metadata ?? {}, seq: posted.length, createdAt: '', senderId: undefined, senderName: undefined };
        },
      };

      // Haiku infers needs_help on silence (NOT authoritative — it's a guess).
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'waiting at the Claude Code prompt',
        reason: 'cursor at prompt',
      });

      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),
          getVisibleScreen: vi.fn().mockReturnValue(''),
        }),
        assessStall,
        // The production wiring: monitor status change → chat status line.
        onStatusChange: (jobId, status, summary) => {
          postAgentChatStatusLine(
            { channelService, emitAgentMessage: () => {}, lastChatStatusByJob },
            { jobId, channelId: 'channel-1', status, summary },
          );
        },
      });

      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');

      // Distinct (digit-free, so they survive fingerprint normalisation) screens
      // standing in for the agent resuming with genuinely new output each cycle.
      const RESUME_SCREENS = ['scaffolding routes', 'wiring the database', 'rendering the dashboard'];

      // Drive THREE cycles of REAL churn: working → (silence → infer needs_help)
      // → (GENUINELY new terminal content recovers to working) → repeat. With
      // the monitor's heartbeat-hold in place, spinner noise alone no longer
      // flaps; but real resume/quiesce cycles still produce working↔needs_help
      // transitions. The chat must collapse them to ONE needs_help line:
      // working/idle never post and don't advance the dedup anchor, so the
      // repeated needs_help stays deduped.
      for (let cycle = 0; cycle < 3; cycle++) {
        // Silence beyond WORKING_EXPIRY_MS (20s) → triggers stall assessment.
        term.lastOutputAt = Date.now() - 25_000;
        (monitor as any).evaluate();
        await flushPromises();
        expect(monitor.getStatus('job-1').status).toBe('needs_help');

        // Genuinely new terminal content after the cooldown → recovers to
        // working (changed fingerprint, not heartbeat).
        (deps.terminalManager.getVisibleScreen as any).mockReturnValue(RESUME_SCREENS[cycle]);
        term.lastOutputAt = Date.now() + 6_000;
        (monitor as any).evaluate();
        expect(monitor.getStatus('job-1').status).toBe('working');
      }

      // The monitor churned working↔needs_help across 3 real cycles; chat saw ONE line.
      expect(posted.map((p) => p.status)).toEqual(['needs_help']);
      expect(posted[0].content).toBe('❓ Needs your input — waiting at the Claude Code prompt');
      // And categorically: not a single working/idle bubble leaked through.
      expect(posted.some((p) => p.status === 'working' || p.status === 'idle')).toBe(false);
    });
  });

  describe('inferred needs_help holds against TUI heartbeat (anti-flap at the monitor)', () => {
    // The root cause behind the flooded agent chat AND the cascade
    // into "monitoring degraded": a MONITOR-INFERRED needs_help (Haiku /
    // quiescence guess, not the agent's own job_status call) was flipped
    // straight back to 'working' by ANY fresh terminal byte. For a TUI-
    // delegated agent (Claude Code) waiting at a prompt, the spinner/footer
    // keeps emitting heartbeat bytes, so the job oscillated working↔needs_help
    // every poll — and each cycle fired a fresh Haiku assessment (200+ calls
    // for one waiting agent over ~80 min, the load that tipped the assessor
    // into the degraded backoff). Re-engagement must require the observable
    // context to actually CHANGE, not just heartbeat noise.

    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    // A Claude Code prompt sitting on a question. Load-bearing property: it
    // stays STABLE poll-to-poll while the agent waits (a real TUI redraws its
    // spinner/footer, but those are digit-collapsed in the fingerprint and the
    // question text itself doesn't change).
    const WAITING_SCREEN = '? Which dashboard should I build?\n  1. Server overview\n  2. Per-project\n> ';

    function driveToInferredNeedsHelp(visibleScreen: string) {
      const term = { id: 't1', label: 'terminal_1', lastOutputAt: 0, jobId: 'job-1' };
      const getVisibleScreen = vi.fn().mockReturnValue(visibleScreen);
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([term]),
          getVisibleScreen,
        }),
        assessStall: vi.fn().mockResolvedValue({
          status: 'needs_help',
          summary: 'waiting at the Claude Code prompt',
          reason: 'cursor at prompt',
        }),
      });
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.syncStatus('job-1', 'working');
      return { term, getVisibleScreen };
    }

    it('does NOT flip back to working on heartbeat output while the visible screen is unchanged', async () => {
      const { term } = driveToInferredNeedsHelp(WAITING_SCREEN);

      // Silence → Haiku infers needs_help (a guess — not authoritative).
      term.lastOutputAt = Date.now() - 25_000;
      (monitor as any).evaluate();
      await flushPromises();
      expect(monitor!.getStatus('job-1').status).toBe('needs_help');
      expect((monitor as any).state.get('job-1').terminalStateAuthoritative).toBe(false);

      // TUI keeps emitting heartbeat bytes (lastOutputAt goes fresh) but the
      // visible screen — the question — is UNCHANGED. Must NOT re-engage.
      term.lastOutputAt = Date.now() + 6_000; // past the reactivation cooldown
      (monitor as any).evaluate();
      expect(monitor!.getStatus('job-1').status).toBe('needs_help');

      // Still no flap on the next poll.
      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();
      expect(monitor!.getStatus('job-1').status).toBe('needs_help');
    });

    it('recovers to working when the visible screen genuinely changes (agent resumed / user answered)', async () => {
      const { getVisibleScreen, term } = driveToInferredNeedsHelp(WAITING_SCREEN);

      term.lastOutputAt = Date.now() - 25_000;
      (monitor as any).evaluate();
      await flushPromises();
      expect(monitor!.getStatus('job-1').status).toBe('needs_help');

      // New content appears — the agent picked the work back up (or the user
      // answered and Claude Code started responding). Fingerprint changes →
      // genuine re-engagement.
      getVisibleScreen.mockReturnValue('Building the server overview dashboard...\n  - scaffolding routes');
      term.lastOutputAt = Date.now() + 6_000;
      (monitor as any).evaluate();
      expect(monitor!.getStatus('job-1').status).toBe('working');
    });
  });

  describe('authoritative-completed holds against an idle AI-CLI prompt redraw (ready-for-review clobber)', () => {
    // Regression: an interactive Claude Code coder
    // finished, ran `runhq ready-for-review` → the job was set to AUTHORITATIVE
    // 'completed'. But the leftover Claude Code PTY stays alive at its prompt,
    // continuously redrawing its full-screen TUI footer (the input box + the
    // task-instructions hint). That redraw is high-VOLUME (well over the
    // SUBSTANTIAL_OUTPUT_BYTES=500 threshold) even though the agent is doing
    // NO work — it is idle, waiting for a user it will never get.
    //
    // The substantial-output escape hatch in evaluateJob treated that byte
    // volume as "genuine ongoing work" and unlatched the authoritative
    // completed → 'working'. Once 'working', the change-quiescence trigger
    // asked the stall assessor to classify the static prompt, which returned
    // 'needs_help' ("Claude Code waiting for user input at prompt with task
    // instructions") — clobbering the completion. The job then reads
    // needs_help forever, which also silently disables PR auto-audit and
    // auto-fix dispatch (both key off status === 'completed').
    //
    // CRITICAL TIMING (why these tests model multiple polls, not one): the
    // transition into 'completed' sets a REACTIVATION_COOLDOWN (activityBaseline
    // = completion + 5s), so the escape hatch cannot even evaluate for ~5s. By
    // the time it first runs, the coder's turn has finalised and the on-screen
    // `ready-for-review` tool block has SETTLED to the idle prompt. Any fix that
    // snapshots the screen AT the completion instant therefore compares the
    // settled idle prompt against a stale ready-for-review frame — they always
    // differ, the gate is permanently open, and the clobber still happens. The
    // correct signal is the poll-to-poll delta: once settled, the idle prompt is
    // byte-for-byte stable across consecutive polls; genuine new work moves it
    // every poll. These tests reproduce that timing (ready-for-review frame at
    // the completion instant → settled idle prompt for all later polls).

    function flushPromises() {
      return new Promise((resolve) => setImmediate(resolve));
    }

    // The `ready-for-review` tool block still on screen at the completion
    // instant (what a completion-instant snapshot would capture).
    const READY_FOR_REVIEW_FRAME =
      '● runhq ready-for-review\n' +
      '  ⎿ Marked ready for review.\n' +
      '  I have opened the PR and marked the task ready for review.';

    // A Claude Code prompt sitting idle AFTER the turn settled, showing the
    // task-instructions hint. Stays byte-for-byte identical poll-to-poll while
    // the agent waits (the real footer redraws, but the visible TEXT is the
    // same). Long enough that a single redraw exceeds the 500-byte threshold.
    const IDLE_PROMPT =
      '╭─────────────────────────────────────────────────────────────╮\n' +
      '│ > Try "edit <filepath>" to tell Claude what to work on        │\n' +
      '╰─────────────────────────────────────────────────────────────╯\n' +
      '  Task: implement the dashboard and open a PR when ready.\n' +
      '  ⏵⏵ accept edits on (shift+tab to cycle)';

    function makeIdleClaudeTerminal() {
      return {
        id: 't1',
        label: 'terminal_1',
        lastOutputAt: 0,
        outputBytesInWindow: 0,
        detectedCli: 'claude',
        jobId: 'job-1',
      };
    }

    /**
     * Drive a job through the real ready-for-review flow and up to the settle:
     *   working → `ready-for-review` (authoritative completed, screen shows the
     *   tool block) → one poll DURING the reactivation cooldown at which the
     *   screen has already settled to the idle prompt.
     *
     * Returns the term, state, and the reactivation baseline so each test can
     * fire the first post-cooldown escape-hatch poll with controlled timing.
     * After this helper: currentStatus === 'completed', s.contextFingerprint is
     * the settled idle prompt, and the cooldown has NOT yet elapsed.
     */
    function driveToSettledCompletion(getVisibleScreen: ReturnType<typeof vi.fn>) {
      const term = makeIdleClaudeTerminal();
      // Wire the terminal into the session list up front so the settle poll
      // records the real (idle-prompt) screen as the context fingerprint.
      (deps.terminalManager.getSessionsByJob as any).mockReturnValue([term]);
      getVisibleScreen.mockReturnValue(READY_FOR_REVIEW_FRAME);

      monitor!.track('job-1', 'channel-1');
      monitor!.syncStatus('job-1', 'working');
      // The coder's in-terminal `runhq ready-for-review` → HTTP handler →
      // onSetJobStatus → setStatusFromAgent('completed', authoritative). The
      // ready-for-review block is still on screen at this instant.
      monitor!.setStatusFromAgent('job-1', 'completed', 'Ready for review');
      expect(monitor!.getStatus('job-1').status).toBe('completed');

      const s = (monitor as any).state.get('job-1');
      const baseline: number = s.activityBaselineAt; // completion + 5s cooldown

      // Settle poll, DURING the cooldown (3s after completion): the turn has
      // finalised and the screen is now the idle prompt. isActive is false here
      // (cooldown not elapsed) so the escape hatch is skipped, but the poll
      // records the settled idle prompt as the current context fingerprint.
      getVisibleScreen.mockReturnValue(IDLE_PROMPT);
      term.lastOutputAt = baseline - 2_000;
      term.outputBytesInWindow = 800;
      (monitor as any).evaluateJob('job-1', s, baseline - 2_000);
      expect(monitor!.getStatus('job-1').status).toBe('completed');

      return { term, s, baseline };
    }

    it('does NOT unlatch authoritative-completed on a high-byte idle prompt redraw (screen stable across polls, post-cooldown)', () => {
      const getVisibleScreen = vi.fn();
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen,
        }),
        onStatusChange: vi.fn(),
        assessStall: vi.fn(),
      });
      // The terminal list must include our term — wire it after we have it.
      monitor = new JobActivityMonitor(deps);
      const { term, s, baseline } = driveToSettledCompletion(getVisibleScreen);
      (deps.terminalManager.getSessionsByJob as any).mockReturnValue([term]);

      // First post-cooldown poll (8s after completion): the idle PTY keeps
      // redrawing its footer — substantial byte volume, fresh output — but the
      // VISIBLE screen is unchanged from the previous (settle) poll.
      term.lastOutputAt = baseline + 3_000;
      term.outputBytesInWindow = 800; // >> SUBSTANTIAL_OUTPUT_BYTES (500)
      (monitor as any).evaluateJob('job-1', s, baseline + 3_000);

      // A completion-instant-snapshot fix leaves the gate open here (settled
      // idle prompt ≠ ready-for-review frame → unlatch); master unlatches on
      // byte volume alone. The poll-to-poll-delta fix sees the stable screen
      // and holds the authoritative completed.
      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('full clobber repro: settled idle prompt → (escape hatch) working → change-quiescence needs_help (must stay completed)', async () => {
      const getVisibleScreen = vi.fn();
      const assessStall = vi.fn().mockResolvedValue({
        status: 'needs_help',
        summary: 'Claude Code waiting for user input at prompt with task instructions',
        reason: 'cursor at prompt',
      });
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen,
        }),
        assessStall,
      });
      monitor = new JobActivityMonitor(deps);
      const { term, s, baseline } = driveToSettledCompletion(getVisibleScreen);
      (deps.terminalManager.getSessionsByJob as any).mockReturnValue([term]);

      // Poll A — first post-cooldown escape-hatch evaluation. On a broken build
      // this unlatches completed → working (byte volume, unchanged screen).
      term.lastOutputAt = baseline + 3_000;
      term.outputBytesInWindow = 800;
      (monitor as any).evaluateJob('job-1', s, baseline + 3_000);
      await flushPromises();

      // Poll B — 20s+ after the screen last changed (the settle poll). If the
      // job had (wrongly) moved to 'working', the change-quiescence trigger now
      // fires and the assessor classifies the static idle prompt as needs_help
      // — the exact production end state. With the fix the job never left
      // completed, so change-quiescence (working/running only) never runs.
      term.lastOutputAt = baseline + 19_000;
      term.outputBytesInWindow = 800;
      (monitor as any).evaluateJob('job-1', s, baseline + 19_000);
      await flushPromises();

      expect(assessStall).not.toHaveBeenCalled();
      expect(monitor.getStatus('job-1').status).toBe('completed');
    });

    it('still recovers when the AI-CLI genuinely resumes work (visible screen moves between polls)', () => {
      // Protected behaviour: the escape hatch must STILL fire for genuine new
      // work. When Claude Code streams a reply / a build runs / an npm install
      // progresses, the visible screen CHANGES from the settled idle prompt —
      // that is real re-engagement and the job correctly reopens to 'working'.
      const getVisibleScreen = vi.fn();
      deps = createMockDeps({
        terminalManager: terminalManagerMock({
          getSessionsByJob: vi.fn().mockReturnValue([]),
          getVisibleScreen,
        }),
        onStatusChange: vi.fn(),
      });
      monitor = new JobActivityMonitor(deps);
      const { term, s, baseline } = driveToSettledCompletion(getVisibleScreen);
      (deps.terminalManager.getSessionsByJob as any).mockReturnValue([term]);

      // First post-cooldown poll: genuinely new content has appeared on screen
      // (a streaming reply) AND byte volume is substantial → the screen moved
      // since the previous (settled) poll → real re-engagement.
      getVisibleScreen.mockReturnValue(
        'I\'ll pick the task back up and refactor the auth middleware now...\n' +
        '  - reading src/auth/middleware.ts',
      );
      term.lastOutputAt = baseline + 3_000;
      term.outputBytesInWindow = 5000;
      (monitor as any).evaluateJob('job-1', s, baseline + 3_000);

      expect(monitor.getStatus('job-1').status).toBe('working');
      expect(monitor.getStatus('job-1').modality).toBe('terminal');
    });
  });

  describe('onWorkingObservation — "this job is STILL working"', () => {
    // onStatusChange fires on TRANSITIONS, so a round that starts and then
    // spends six minutes rewriting files announces itself once, before any of
    // that work exists. Anything derived from what the session PRODUCES has to
    // be re-asked while the round runs.
    const trackedMonitor = (onWorkingObservation: Mock<NonNullable<JobActivityMonitorDeps['onWorkingObservation']>>) => {
      deps = createMockDeps({ onWorkingObservation, onStatusChange: vi.fn() });
      const m = new JobActivityMonitor(deps);
      m.track('job-1', 'channel-1');
      return m;
    };

    /** One tick's observation pass, without the per-job evaluation that would settle an idle job. */
    const tickAt = (m: JobActivityMonitor, now: number) => {
      for (const [jobId, s] of (m as any).state) (m as any).observeWorkingJob(jobId, s, now);
    };

    it('fires once per interval for as long as the job keeps working', () => {
      const onWorkingObservation = vi.fn();
      monitor = trackedMonitor(onWorkingObservation);
      // A monitor-driven transition: the consumer already heard about it
      // through onStatusChange, so the observation clock starts here.
      const s = (monitor as any).state.get('job-1');
      (monitor as any).transitionTo('job-1', s, 'working', null, 'terminal', 'output detected');
      const start = Date.now();
      const interval = monitor.WORKING_OBSERVATION_INTERVAL_MS;

      tickAt(monitor, start + 3_000);
      tickAt(monitor, start + interval - 1_000);
      expect(onWorkingObservation).not.toHaveBeenCalled();

      tickAt(monitor, start + interval + 1_000);
      expect(onWorkingObservation).toHaveBeenCalledTimes(1);
      expect(onWorkingObservation).toHaveBeenCalledWith('job-1');

      // Throttled: the next ticks are silent until another interval passes.
      tickAt(monitor, start + interval + 4_000);
      expect(onWorkingObservation).toHaveBeenCalledTimes(1);
      tickAt(monitor, start + interval * 2 + 2_000);
      expect(onWorkingObservation).toHaveBeenCalledTimes(2);
    });

    // syncStatus is an EXTERNAL authority replaying the DB (the agent's
    // job_status tool, the chat dispatch path, a boot sync). The monitor never
    // announced that transition, so there is nothing to avoid duplicating and
    // the first tick observes immediately.
    it('observes a job it finds already working without a transition of its own', () => {
      const onWorkingObservation = vi.fn();
      monitor = trackedMonitor(onWorkingObservation);
      monitor.syncStatus('job-1', 'working');

      tickAt(monitor, Date.now());
      expect(onWorkingObservation).toHaveBeenCalledTimes(1);
    });

    it('says nothing about a job that is no longer working', () => {
      const onWorkingObservation = vi.fn();
      monitor = trackedMonitor(onWorkingObservation);
      monitor.syncStatus('job-1', 'completed');

      tickAt(monitor, Date.now() + monitor.WORKING_OBSERVATION_INTERVAL_MS * 3);
      expect(onWorkingObservation).not.toHaveBeenCalled();
    });

    it('a throwing consumer cannot take the monitor timer down with it', () => {
      const onWorkingObservation = vi.fn(() => { throw new Error('cloud read failed'); });
      monitor = trackedMonitor(onWorkingObservation);
      monitor.syncStatus('job-1', 'working');

      expect(() => tickAt(monitor!, Date.now())).not.toThrow();
      expect(onWorkingObservation).toHaveBeenCalledTimes(1);
    });
  });

  /**
   * The monitor's tracked set is only filled at boot (from the non-archived
   * jobs) and on `created`, and emptied by teardown (`untrack`). A job archived
   * at boot, or closed by the deployed-jobs reaper, therefore fell out of it
   * for good: Resume and Unarchive only ever called `syncStatus`, a no-op for an
   * untracked job, so every later round in that job was invisible — no
   * working/completed transitions, and none of the "still working"
   * observations the resumed-round ticket reopen hangs off. Regression: a job
   * archived when the process booted ran two rounds on a deployed ticket
   * without its row ever leaving `completed`.
   */
  describe('reconcile — the monitor follows the job row back into the list', () => {
    const job = (overrides: Partial<{ status: any; archivedAt: number | null }> = {}) => ({
      id: 'job-1', channelId: 'channel-1', status: 'working' as any, statusSummary: null, archivedAt: null, ...overrides,
    });

    it('tracks a job it had dropped once the job is back in the list, and observes its round', () => {
      const onWorkingObservation = vi.fn();
      deps = createMockDeps({ onWorkingObservation, onStatusChange: vi.fn() });
      monitor = new JobActivityMonitor(deps);
      // Never tracked (archived at boot) — Resume brings the row back as `working`.
      monitor.reconcile(job({ status: 'working' }));

      expect(monitor.listTrackedJobIds()).toEqual(['job-1']);
      expect(monitor.getStatus('job-1').status).toBe('working');
      for (const [jobId, s] of (monitor as any).state) (monitor as any).observeWorkingJob(jobId, s, Date.now());
      expect(onWorkingObservation).toHaveBeenCalledWith('job-1');
    });

    it('re-tracks a job its teardown untracked (the reaper closed it), at the row\'s status', () => {
      deps = createMockDeps();
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');
      monitor.untrack('job-1');

      monitor.reconcile(job({ status: 'completed' }));

      expect(monitor.getStatus('job-1').status).toBe('completed');
      // A replayed terminal state is held as authoritative, exactly as at boot.
      expect((monitor as any).state.get('job-1').terminalStateAuthoritative).toBe(true);
    });

    it('does not start tracking an archived job', () => {
      deps = createMockDeps();
      monitor = new JobActivityMonitor(deps);

      monitor.reconcile(job({ status: 'completed', archivedAt: 1000 }));

      expect(monitor.listTrackedJobIds()).toEqual([]);
    });

    it('still syncs the status of an archived job it already tracks', () => {
      deps = createMockDeps();
      monitor = new JobActivityMonitor(deps);
      monitor.track('job-1', 'channel-1');

      monitor.reconcile(job({ status: 'completed', archivedAt: 1000 }));

      expect(monitor.getStatus('job-1').status).toBe('completed');
    });
  });
});
