/**
 * Regression: the job-scoped DESIGN loop (`AgentConversationService
 * .sendJobDesignMessage`, QuickTask Branch B) runs with NO workflow engine
 * (it designs, it does not execute a run). Asked to
 * "make daily blog post", → the design agent posts a preamble ("I need a
 * couple of details… let me ask the most important one:") then calls
 * `ask_user` — but ServerToolExecutor gated the question-posting path on
 * `this.deps.engine` being present, so with no engine it fell through to a
 * bare `{ waitingForUser: true }`: the question was NEVER posted, the user
 * saw only the preamble, and the build stalled forever.
 *
 * `modify_workflow`'s destructive-op confirmation works in this exact
 * engine-less design loop because it resolves its awaiter via
 * `this.awaiter ?? this.awaiterResolver()`. `ask_user` must do the same.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ServerToolExecutor } from './ServerToolExecutor.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';

const stubAgentService = { get: () => ({ id: 'agent_test', serverId: 'srv_test' }) } as any;
const stubConfig = { dataDir: '/tmp' } as any;

let posted: Array<{ message: string; metadata?: Record<string, unknown> }>;
let chatPoster: AgentChatPoster;
let awaiter: { awaitNextUserMessage: ReturnType<typeof vi.fn> };

beforeEach(() => {
  posted = [];
  chatPoster = {
    post: (a: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }) => {
      posted.push({ message: a.message, metadata: a.metadata });
      return true;
    },
  } as any;
  awaiter = { awaitNextUserMessage: vi.fn(async () => 'WordPress, weekly, technical tone') };
});

describe('ServerToolExecutor.ask_user in the engine-less job design loop', () => {
  it('posts the question and awaits the reply via the awaiter (NO engine) — not a dropped waitingForUser', async () => {
    // Exactly the design-loop wiring: jobId + chatPoster + awaiter, NO engine.
    const exec = new ServerToolExecutor('agent_test', 'job_design_1', {
      agentService: stubAgentService,
      config: stubConfig,
      chatPoster,
      awaiter: awaiter as any,
      // engine: deliberately ABSENT — this is the design loop.
      // runId: deliberately ABSENT — design loop uses jobId as the synthetic run.
    } as any);

    const r = await exec.execute('ask_user', {
      question: 'Where should the daily blog post be published?',
      reason: 'Needed to wire the publish step.',
      options: ['WordPress', 'Ghost', 'Markdown file'],
    });

    // The question MUST have been posted to the job chat (user can see it).
    expect(posted.length).toBe(1);
    expect(posted[0].message).toContain('Where should the daily blog post be published?');
    // It MUST have blocked on the awaiter (the engine-less primitive).
    expect(awaiter.awaitNextUserMessage).toHaveBeenCalledWith('job_design_1');
    // And returned the user's reply to the model — NOT a bare waitingForUser.
    expect(r.success).toBe(true);
    expect((r as any).waitingForUser).toBeUndefined();
    expect(JSON.stringify(r)).toContain('WordPress, weekly, technical tone');
  });

  it('with a chatPoster but NO awaiter, POSTS the question then pauses via waitingForUser (never silently drops)', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job_x', {
      agentService: stubAgentService,
      config: stubConfig,
      chatPoster,
      // no engine, no awaiter, no awaiterResolver → legacy resume-driven pause
    } as any);
    const r = await exec.execute('ask_user', { question: 'q?' });
    expect(r.success).toBe(true);
    expect((r as any).waitingForUser).toBe(true);
    // The fix: the question is posted (was dropped before) so the user sees it.
    expect(posted.length).toBe(1);
    expect(posted[0].message).toContain('q?');
  });

  it('with NO chatPoster (real legacy ToolLoopRunner), posts via agentService then pauses', async () => {
    // The legacy run-incapable runner wires no chatPoster — exactly the
    // blog-job path above. The question must still reach the conversation store the
    // job panel renders, via agentService.addMessage.
    const added: Array<{ content: string; metadata?: Record<string, unknown> }> = [];
    const agentSvc = {
      get: () => ({ id: 'agent_test', serverId: 'srv_test' }),
      addMessage: (_a: string, _role: string, content: string, metadata?: Record<string, unknown>) => {
        added.push({ content, metadata });
        return { id: 'msg_1' };
      },
    } as any;
    const emitted: string[] = [];
    const exec = new ServerToolExecutor('agent_test', 'job_legacy', {
      agentService: agentSvc,
      config: stubConfig,
      eventBus: { emit: (event: string) => { emitted.push(event); } },
      // NO chatPoster, NO engine, NO awaiter — the legacy gap.
    } as any);

    const r = await exec.execute('ask_user', {
      question: 'Where should the daily blog post be published?',
      options: ['WordPress', 'Markdown file'],
    });

    expect(r.success).toBe(true);
    expect((r as any).waitingForUser).toBe(true);
    // The question rendered into the conversation store (was a silent drop before).
    expect(added.length).toBe(1);
    expect(added[0].content).toContain('Where should the daily blog post be published?');
    // Options surface as a clickable choiceRequest, same as the design loop.
    expect((added[0].metadata as any)?.choiceRequest?.options).toEqual(['WordPress', 'Markdown file']);
    expect(emitted).toContain('agent:message');
  });

  it('returns an explicit error (never silent success) when the question is empty', async () => {
    const exec = new ServerToolExecutor('agent_test', 'job_x', {
      agentService: stubAgentService,
      config: stubConfig,
      chatPoster,
    } as any);
    const r = await exec.execute('ask_user', { question: '   ' });
    expect(r.success).toBe(false);
    expect(r.error).toBeTruthy();
    expect(posted.length).toBe(0);
  });
});
