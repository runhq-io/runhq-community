/**
 * switchJobCoder — move a job from Claude Code to Codex (or back) without
 * starting a new job.
 *
 * The case: Claude Code hits its usage limit halfway through a ticket. Today
 * the only way to carry on with Codex is a NEW job — a fresh worktree, the
 * partial work left behind. The switch keeps the job, its worktree, its branch
 * and its chat, and puts the other coder to work in the same terminal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { switchJobCoder, type SwitchJobCoderDeps } from './switchJobCoder.js';
import { NOTHING_PRIVATE } from '../privacy/JobPrivacy.js';
import { getTemplate } from '../../workflow/templates.js';
import { coderTerminalOf } from '../../workflow/coderTerminal.js';

type Job = {
  id: string; agentId: string | null; channelId: string | null; status: string;
  statusSummary: string | null; error: string | null; coderLaunchMode: 'chat' | 'terminal'; coderModel?: string | null;
};

function harness(opts: {
  graph?: WorkflowDefinition;
  job?: Partial<Job>;
  loggedIn?: Record<string, boolean>;
  activeRun?: boolean;
  runId?: string | null;
  resumes?: boolean;
  stop?: { stopped: Array<'claude' | 'codex'>; forced: number[]; survivors: number[]; probed: boolean; starting: string[] };
  closedChats?: string[];
} = {}) {
  const job: Job = {
    id: 'job_1', agentId: 'ae_1', channelId: 'chan_1', status: 'needs_help',
    statusSummary: 'Claude hit its usage limit', error: null, coderLaunchMode: 'terminal',
    ...opts.job,
  };
  let definition = opts.graph ?? getTemplate('claude-code').graph;
  const saved: WorkflowDefinition[] = [];
  const emitted: Array<[string, ...unknown[]]> = [];
  const order: string[] = [];
  const deps: SwitchJobCoderDeps = {
    privacy: NOTHING_PRIVATE,
    channelService: {
      addConversationMessage: vi.fn(() => ({ id: 'cm_1' })),
      addChatMessage: vi.fn(() => ({ id: 'cm_1' })),
    },
    jobService: {
      get: (id) => (id === job.id ? { ...job } : null) as never,
      unarchive: vi.fn(() => false),
      clearCoderModel: vi.fn((id: string) => { if (id === job.id) job.coderModel = null; }),
      updateStatus: vi.fn((id, status, fields) => {
        job.status = status;
        if (fields && 'statusSummary' in fields) job.statusSummary = fields.statusSummary ?? null;
        if (fields && 'error' in fields) job.error = fields.error ?? null;
        return { ...job } as never;
      }),
    },
    workflowSvc: {
      forkForJob: () => ({ definition }),
      saveJobWorkflow: vi.fn((_id, def) => { order.push('save'); definition = def; saved.push(def); return { definition: def, updatedAt: 1_234 }; }),
    },
    runSvc: { hasActiveForJob: () => opts.activeRun ?? false },
    triggerRouter: {
      fireManual: vi.fn(async () => { order.push('start'); return opts.runId === undefined ? 'run_9' : opts.runId; }),
      fireChatMessage: vi.fn(async () => { order.push('resume'); return opts.runId === undefined ? 'run_9' : opts.runId; }),
      fireWidgetMessage: vi.fn(async () => null),
    },
    jobCoderDisposition: () => ({ kind: coderTerminalOf(definition.nodes)!.kind, resumes: opts.resumes ?? false }),
    coderReady: (kind) => opts.loggedIn?.[kind] ?? true,
    closeChatCoder: vi.fn(async () => { order.push('close-chat'); return opts.closedChats ?? []; }),
    stopTerminalCoders: vi.fn(async () => { order.push('stop-pty'); return opts.stop ?? { stopped: ['claude' as const], forced: [], survivors: [], probed: true, starting: [] }; }),
    eventBus: { emit: (event: string, ...args: unknown[]) => { emitted.push([event, ...args]); } },
  };
  return { deps, job, saved, emitted, order, definition: () => definition };
}

const actor = { userId: 'u_1', name: 'Kai' };

describe('switchJobCoder', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('rewrites the job graph to the other coder, stops the running one first, then starts the new one on the ticket', async () => {
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });

    expect(result).toMatchObject({ ok: true, from: 'claude', to: 'codex', started: true, runId: 'run_9' });
    // The graph now declares Codex — what every reader of the engine consults.
    expect(coderTerminalOf(h.definition().nodes)).toEqual({ label: 'terminal_1', kind: 'codex' });
    // The order is the contract: the old coder is gone BEFORE the graph is
    // saved and the new one launched, so the launch never hits a PTY the old
    // coder still owns.
    expect(h.order).toEqual(['close-chat', 'stop-pty', 'save', 'start']);
    // Started the way the Run button does: the job-started trigger, so Codex
    // reads the ticket itself (its kickoff), not a bare message.
    expect(h.deps.triggerRouter.fireManual).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job_1', agentId: 'ae_1' }));
    expect(h.deps.triggerRouter.fireChatMessage).not.toHaveBeenCalled();
  });

  it('forgets the model picked in New job — it was a model of the coder the job leaves', async () => {
    h = harness({ job: { coderModel: 'opus' } });
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(h.job.coderModel).toBeNull();
  });

  it('a refused switch keeps the picked model', async () => {
    h = harness({ job: { coderModel: 'opus' }, activeRun: true });
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(h.job.coderModel).toBe('opus');
  });

  it('tells every viewer: the graph changed, and the job changed', async () => {
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(h.emitted).toContainEqual(['jobWorkflow.updated', 'job_1', 1_234, 'chan_1']);
    expect(h.emitted.some(([e, , action]) => e === 'job:change' && action === 'updated')).toBe(true);
  });

  it('announces the closed chats only AFTER the new graph — a viewer told first would re-open the old coder', async () => {
    // A terminal-launched job's Formatted view mirrors the Claude TUI. When
    // its attachment disappears, the pane opens whatever it can for the coder
    // it believes the job runs; hearing "closed" while the graph still says
    // Claude (and the TUI is still being stopped), it mirrors Claude again.
    h = harness({ closedChats: ['claude-7'] });
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    const events = h.emitted.map(([e]) => e);
    expect(h.emitted).toContainEqual(['instance:closed', 'chan_1', 'claude-7']);
    expect(events.indexOf('instance:closed')).toBeGreaterThan(events.indexOf('jobWorkflow.updated'));
  });

  it('a refused switch still announces the chats it closed — they are gone either way', async () => {
    h = harness({ closedChats: ['claude-7'], stop: { stopped: ['claude'], forced: [7], survivors: [7], probed: true, starting: [] } });
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(result).toMatchObject({ ok: false, code: 'could_not_stop' });
    expect(h.emitted).toEqual([['instance:closed', 'chan_1', 'claude-7']]);
  });

  it('a stale "needs your input" from the old coder does not outlive it', async () => {
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(h.job.status).toBe('idle');
    expect(h.job.statusSummary).toMatch(/Codex/);
  });

  it('resumes the conversation the new coder already holds, with a handoff, instead of starting the ticket over', async () => {
    h = harness({ graph: getTemplate('codex').graph, resumes: true });
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'claude', actor });
    expect(result).toMatchObject({ ok: true, from: 'codex', to: 'claude', started: true });
    expect(h.deps.triggerRouter.fireManual).not.toHaveBeenCalled();
    expect(h.deps.triggerRouter.fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job_1',
      message: expect.stringMatching(/Codex/),
      actor: { externalUserId: 'u_1', name: 'Kai' },
    }));
    // The handoff is a message to the job like any other: on record in its
    // chat, where the person can read what the coder was told.
    expect(h.deps.channelService.addConversationMessage).toHaveBeenCalledWith(
      'chan_1', 'user', expect.stringMatching(/taking this task back over from Codex/), expect.objectContaining({ senderId: 'u_1' }),
    );
  });

  it('a chat-launched job stays in the chat on the new coder — its chat process is closed, the launch mode kept', async () => {
    h = harness({ job: { coderLaunchMode: 'chat' } });
    await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(h.deps.closeChatCoder).toHaveBeenCalled();
    expect(h.job.coderLaunchMode).toBe('chat');
  });

  it('a finished job is switched but not restarted: the next Run or message uses the new coder', async () => {
    h = harness({ job: { status: 'completed', statusSummary: 'Task complete' } });
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(result).toMatchObject({ ok: true, started: false, runId: null });
    expect(coderTerminalOf(h.definition().nodes)?.kind).toBe('codex');
    expect(h.deps.triggerRouter.fireManual).not.toHaveBeenCalled();
    expect(h.job.status).toBe('completed');
    expect(h.job.statusSummary).toBe('Task complete');
  });

  it('a queued job keeps its place in the queue on the new coder', async () => {
    h = harness({ job: { status: 'queued', statusSummary: 'Waiting for room' } });
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(result).toMatchObject({ ok: true, started: false });
    expect(h.job.status).toBe('queued');
  });

  it('says so when nothing started, rather than reporting a coder at work', async () => {
    h = harness({ runId: null });
    const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
    expect(result).toMatchObject({ ok: true, started: false, runId: null });
    expect(h.job.status).toBe('idle');
    expect(h.job.statusSummary).toMatch(/Run/);
  });

  describe('refusals', () => {
    it('refuses a coder whose CLI is not logged in on this server — before touching the job', async () => {
      h = harness({ loggedIn: { codex: false } });
      const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
      expect(result).toMatchObject({ ok: false, code: 'not_logged_in' });
      expect(h.saved).toEqual([]);
      expect(h.deps.stopTerminalCoders).not.toHaveBeenCalled();
    });

    it('refuses while a run is in flight', async () => {
      h = harness({ activeRun: true });
      expect(await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor })).toMatchObject({ ok: false, code: 'active_run' });
      expect(h.saved).toEqual([]);
    });

    it('refuses a job whose graph launches no coder', async () => {
      h = harness({ graph: getTemplate('general').graph });
      expect(await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor })).toMatchObject({ ok: false, code: 'no_coder' });
    });

    it('refuses a switch to the coder the job already runs', async () => {
      expect(await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'claude', actor })).toMatchObject({ ok: false, code: 'already' });
      expect(h.deps.stopTerminalCoders).not.toHaveBeenCalled();
    });

    it('refuses — after stopping nothing — when the process table could not be read: "nothing found" is not "nothing running"', async () => {
      h = harness({ stop: { stopped: [], forced: [], survivors: [], probed: false, starting: [] } });
      const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
      expect(result).toMatchObject({ ok: false, code: 'could_not_stop' });
      expect(h.saved).toEqual([]);
      expect(h.deps.triggerRouter.fireManual).not.toHaveBeenCalled();
    });

    it('refuses when the old coder outlived the kill — a launch would land inside its TUI', async () => {
      h = harness({ stop: { stopped: ['claude'], forced: [7], survivors: [7], probed: true, starting: [] } });
      const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
      expect(result).toMatchObject({ ok: false, code: 'could_not_stop', message: expect.stringMatching(/still running/) });
      expect(h.saved).toEqual([]);
    });

    it('refuses while the old coder is still starting in the terminal — a launch would be skipped or land in its TUI', async () => {
      h = harness({ stop: { stopped: [], forced: [], survivors: [], probed: true, starting: ['term-1'] } });
      const result = await switchJobCoder(h.deps, { jobId: 'job_1', kind: 'codex', actor });
      expect(result).toMatchObject({ ok: false, code: 'could_not_stop', message: expect.stringMatching(/still starting/) });
      expect(h.saved).toEqual([]);
    });

    it('refuses an unknown job', async () => {
      expect(await switchJobCoder(h.deps, { jobId: 'nope', kind: 'codex', actor })).toMatchObject({ ok: false, code: 'not_found' });
    });
  });
});
