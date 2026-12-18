/**
 * POST /api/jobs/:id/coder — switch a job's coder (Claude Code ⇄ Codex) in
 * place: same job, same worktree, same chat.
 *
 * The bug this covers: with Claude Code rate-limited mid-ticket, the only way
 * to carry on with Codex was a NEW job. The route rewrites the job's own
 * workflow to the other coder and starts it the way the Run button would.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb } from '../../db/index.js';
import { JobService } from '../../services/JobService.js';
import { createJobRoutes } from './jobs.js';
import { getTemplate } from '../../workflow/templates.js';
import { coderTerminalOf } from '../../workflow/coderTerminal.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

function buildApp(opts: {
  graph?: WorkflowDefinition;
  loggedIn?: Partial<Record<'claude' | 'codex', boolean>>;
  activeRun?: boolean;
  withSubsystem?: boolean;
  claudeSessions?: Array<{ id: string; kind: 'process' | 'mirror'; exited: boolean; claudeSessionId: string; terminalId: string | null }>;
  /** The agent's Codex chat sessions, given the job's id. */
  codexSessions?: (jobId: string) => Array<{ id: string; exited: boolean; jobId?: string; terminalId: string | null }>;
  jobTerminals?: string[];
  /** The coders the job's project sends to a coder gateway (no sign-in needed). */
  gatewayFor?: Array<'claude' | 'codex'>;
} = {}) {
  const db = initDb({ path: ':memory:' });
  const jobService = new JobService(db);
  const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'tool library' }, 'ws_switch_test');
  jobService.setChannelId(job.id, 'agent_chan_1');
  jobService.updateStatus(job.id, 'needs_help', { statusSummary: 'Claude hit its usage limit' });
  let definition = opts.graph ?? getTemplate('claude-code').graph;
  const emit = vi.fn();
  const fireManual = vi.fn(async () => 'run_1');
  const fireChatMessage = vi.fn(async () => 'run_2');
  const saveJobWorkflow = vi.fn((_id: string, def: WorkflowDefinition) => { definition = def; return { definition, updatedAt: 42 }; });
  const closed: string[] = [];
  const app = createJobRoutes({
    config: { serverId: 'ws_switch_test', authMode: 'none' },
    roleService: {},
    jobService,
    eventBus: { emit },
    channelService: { addConversationMessage: vi.fn(() => ({ id: 'cm_1' })), addChatMessage: vi.fn(() => ({ id: 'cm_1' })) },
    coderKinds: () => [
      { kind: 'claude', label: 'Claude Code', loggedIn: opts.loggedIn?.claude ?? true },
      { kind: 'codex', label: 'Codex', loggedIn: opts.loggedIn?.codex ?? true },
    ],
    coderGateways: {
      launchFor: (projectId: string | null | undefined) =>
        projectId === 'p1' && opts.gatewayFor?.includes('codex')
          ? { codex: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: null, model: 'qwen2.5-coder:1.5b' } }
          : {},
    },
    claudeCodeManager: {
      getSessionsForAgent: () => opts.claudeSessions ?? [],
      close: vi.fn(async (id: string) => { closed.push(id); }),
    },
    codexChatManager: {
      getSessionsForAgent: () => opts.codexSessions?.(job.id) ?? [],
      close: vi.fn(async (id: string) => { closed.push(id); }),
    },
    terminalManager: {
      getSessionsByJob: () => [],
      getSession: (id: string) => (opts.jobTerminals?.includes(id) ? { jobId: job.id } : undefined),
    },
    workflowSubsystem: opts.withSubsystem === false ? null : {
      triggerRouter: { fireManual, fireChatMessage, fireWidgetMessage: vi.fn(async () => null) },
      runSvc: { hasActiveForJob: () => opts.activeRun ?? false },
      workflowSvc: {
        getJobWorkflow: () => ({ definition }),
        forkForJob: () => ({ definition }),
        saveJobWorkflow,
      },
      jobCoderDisposition: () => ({ kind: coderTerminalOf(definition.nodes)?.kind ?? 'claude', resumes: false }),
    },
  } as any);
  return { app, jobService, job, emit, fireManual, fireChatMessage, saveJobWorkflow, definition: () => definition, closed };
}

const post = (app: ReturnType<typeof buildApp>['app'], id: string, body: unknown) =>
  app.request(`/jobs/${id}/coder`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('POST /api/jobs/:id/coder', () => {
  let ctx: ReturnType<typeof buildApp>;
  beforeEach(() => { ctx = buildApp(); });
  afterEach(() => closeDb());

  it('moves the job to Codex and starts it — no new job', async () => {
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ from: 'claude', to: 'codex', started: true, runId: 'run_1', coder: { kind: 'codex' } });
    expect(body.data.job.id).toBe(ctx.job.id);
    // The graph the job runs on now launches Codex.
    expect(coderTerminalOf(ctx.definition().nodes)).toEqual({ label: 'terminal_1', kind: 'codex' });
    expect(ctx.fireManual).toHaveBeenCalledWith(expect.objectContaining({ jobId: ctx.job.id, agentId: 'ae_1' }));
    // The stale "needs your input" from the rate-limited coder is gone.
    expect(ctx.jobService.get(ctx.job.id)?.status).toBe('idle');
    // Viewers of the graph and of the job both hear about it.
    expect(ctx.emit).toHaveBeenCalledWith('jobWorkflow.updated', ctx.job.id, 42, 'agent_chan_1');
    expect(ctx.emit).toHaveBeenCalledWith('job:change', expect.objectContaining({ id: ctx.job.id }), 'updated');
  });

  it('closes the chat that mirrors the job\'s terminal Claude — the pane stops showing Claude', async () => {
    // A terminal-launched job: the Formatted view is a read-only mirror of the
    // `claude` TUI in the job's terminal. The switch stops that TUI; the
    // mirror must go with it, or the pane keeps rendering the Claude
    // conversation and offers "switch to Codex" on a job that already runs it.
    ctx = buildApp({
      jobTerminals: ['term_job'],
      claudeSessions: [
        { id: 'claude-mirror', kind: 'mirror', exited: false, claudeSessionId: 'conv_tui', terminalId: 'term_job' },
        { id: 'claude-elsewhere', kind: 'mirror', exited: false, claudeSessionId: 'conv_other', terminalId: 'term_other' },
      ],
    });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(200);
    expect(ctx.closed).toEqual(['claude-mirror']);
    expect(ctx.emit).toHaveBeenCalledWith('instance:closed', 'agent_chan_1', 'claude-mirror');
  });

  it('closes the old coder\'s EXITED chat too — kept for Continue, it would continue the wrong coder', async () => {
    ctx = buildApp({
      jobTerminals: ['term_job'],
      claudeSessions: [
        { id: 'claude-dead', kind: 'process', exited: true, claudeSessionId: 'conv_x', terminalId: 'term_job' },
      ],
    });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(200);
    expect(ctx.closed).toEqual(['claude-dead']);
    expect(ctx.emit).toHaveBeenCalledWith('instance:closed', 'agent_chan_1', 'claude-dead');
  });

  it('switching back to Claude closes the job\'s Codex chat, live or exited', async () => {
    ctx = buildApp({
      graph: getTemplate('codex').graph,
      jobTerminals: ['term_job'],
      codexSessions: (jobId) => [
        { id: 'codex-job', exited: true, jobId, terminalId: null },
        { id: 'codex-pane', exited: false, terminalId: 'term_job' },
        { id: 'codex-other', exited: false, jobId: 'job_other', terminalId: 'term_other' },
      ],
    });
    const res = await post(ctx.app, ctx.job.id, { kind: 'claude' });
    expect(res.status).toBe(200);
    expect(ctx.closed).toEqual(['codex-job', 'codex-pane']);
  });

  it('409 with a reason when the target CLI is not signed in — and the job is untouched', async () => {
    ctx = buildApp({ loggedIn: { codex: false } });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, code: 'not_logged_in', error: expect.stringMatching(/Codex/) });
    expect(ctx.saveJobWorkflow).not.toHaveBeenCalled();
    expect(ctx.jobService.get(ctx.job.id)?.status).toBe('needs_help');
  });

  it('switches to a coder the job’s project sends to a gateway, though its CLI is not signed in', async () => {
    ctx = buildApp({ loggedIn: { codex: false }, gatewayFor: ['codex'] });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(200);
    expect(coderTerminalOf(ctx.definition().nodes)?.kind).toBe('codex');
  });

  it('409 when the job already runs that coder', async () => {
    const res = await post(ctx.app, ctx.job.id, { kind: 'claude' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('already');
  });

  it('409 while a run is in flight', async () => {
    ctx = buildApp({ activeRun: true });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('active_run');
  });

  it('409 for a job that runs no coder', async () => {
    ctx = buildApp({ graph: getTemplate('general').graph });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('no_coder');
  });

  it('400 on a kind that is not a coder', async () => {
    const res = await post(ctx.app, ctx.job.id, { kind: 'gemini' });
    expect(res.status).toBe(400);
  });

  it('404 on an unknown job', async () => {
    const res = await post(ctx.app, 'job_nope', { kind: 'codex' });
    expect(res.status).toBe(404);
  });

  it('503 on a server without the workflow subsystem', async () => {
    ctx = buildApp({ withSubsystem: false });
    const res = await post(ctx.app, ctx.job.id, { kind: 'codex' });
    expect(res.status).toBe(503);
  });
});
