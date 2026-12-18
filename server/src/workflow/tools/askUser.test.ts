import { describe, it, expect, vi } from 'vitest';
import { askUserTool, handleAskUser, type AskUserCtx } from './askUser.js';

function mockCtx(opts?: { reply?: string; rejectWith?: Error }): AskUserCtx & {
  posted: string[];
  postedMetadata: Array<Record<string, unknown> | undefined>;
} {
  const posted: string[] = [];
  const postedMetadata: Array<Record<string, unknown> | undefined> = [];
  return {
    posted,
    postedMetadata,
    jobId: 'job_T',
    runId: 'run_T',
    agentId: 'agent_T',
    chatPoster: {
      post: vi.fn(({ message, metadata }: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }) => {
        posted.push(message);
        postedMetadata.push(metadata);
        return true;
      }),
    },
    activeLoop: (opts?.reply || opts?.rejectWith)
      ? {
          awaitNextUserMessage: vi.fn(async () => {
            if (opts?.rejectWith) throw opts.rejectWith;
            return opts!.reply!;
          }),
        }
      : undefined,
  };
}

describe('ask_user tool', () => {
  it('declares expected tool metadata', () => {
    expect(askUserTool.name).toBe('ask_user');
    expect(askUserTool.description).toMatch(/clarifying|ask.*user/i);
    expect(askUserTool.inputSchema).toBeDefined();
  });

  it('rejects empty questions', async () => {
    const ctx = mockCtx({ reply: 'whatever' });
    const r = await handleAskUser({ question: '   ' }, ctx);
    expect((r as any).error).toMatch(/empty|required/i);
  });

  it('errors when no active loop is wired', async () => {
    const ctx = mockCtx();  // no activeLoop
    const r = await handleAskUser({ question: 'which account?' }, ctx);
    expect((r as any).error).toMatch(/active loop|chat surface/i);
  });

  it('errors when no chatPoster is wired', async () => {
    const ctx: any = mockCtx({ reply: 'ok' });
    delete ctx.chatPoster;
    const r = await handleAskUser({ question: 'q?' }, ctx);
    expect((r as any).error).toMatch(/active loop|chat surface/i);
  });

  it('posts the question and returns the reply', async () => {
    const ctx = mockCtx({ reply: '@runhq_test' });
    const r = await handleAskUser({ question: 'which X account?' }, ctx);
    expect(ctx.posted.some(m => /which X account/i.test(m))).toBe(true);
    expect((r as any).userReply).toBe('@runhq_test');
    expect((r as any).question).toBe('which X account?');
  });

  it('includes optional reason paragraph in posted message', async () => {
    const ctx = mockCtx({ reply: 'ok' });
    await handleAskUser({ question: 'q?', reason: 'because we need X for Y' }, ctx);
    expect(ctx.posted[0]).toMatch(/because we need X for Y/);
  });

  it('attaches choiceRequest metadata when options are provided (renders clickable buttons in chat)', async () => {
    const ctx = mockCtx({ reply: 'option A' });
    const r = await handleAskUser(
      { question: 'pick one', options: ['option A', 'option B', 'option C'], reason: 'because' },
      ctx,
    );
    expect((r as any).userReply).toBe('option A');
    const meta = ctx.postedMetadata[0];
    expect(meta).toBeDefined();
    const cr = (meta as any).choiceRequest;
    expect(cr).toBeDefined();
    expect(cr.question).toBe('pick one');
    expect(cr.options).toEqual(['option A', 'option B', 'option C']);
    expect(cr.context).toBe('because');
    expect(cr.allowCustom).toBe(true);
  });

  it('omits choiceRequest metadata when options is missing or empty (plain question)', async () => {
    const ctx1 = mockCtx({ reply: 'r' });
    await handleAskUser({ question: 'q?' }, ctx1);
    expect(ctx1.postedMetadata[0]).toBeUndefined();

    const ctx2 = mockCtx({ reply: 'r' });
    await handleAskUser({ question: 'q?', options: [] }, ctx2);
    expect(ctx2.postedMetadata[0]).toBeUndefined();

    const ctx3 = mockCtx({ reply: 'r' });
    await handleAskUser({ question: 'q?', options: ['  ', ''] }, ctx3);
    expect(ctx3.postedMetadata[0]).toBeUndefined();
  });

  it('dedupes options, trims them, drops empties, caps at 5', async () => {
    const ctx = mockCtx({ reply: 'a' });
    await handleAskUser(
      { question: 'q?', options: [' a ', 'a', 'b', '', 'c', 'd', 'e', 'f', 'g'] },
      ctx,
    );
    const cr = (ctx.postedMetadata[0] as any).choiceRequest;
    expect(cr.options).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('errors when chatPoster.post returns false (no backing chat channel)', async () => {
    // Headless jobs (cron/webhook) have a chatPoster wired but the underlying
    // channelId is missing — `post` no-ops and returns false. Without the
    // return-value check we'd block forever on awaitNextUserMessage waiting
    // for a message that can never arrive.
    const awaitNextUserMessage = vi.fn(async () => 'never reached');
    const ctx: AskUserCtx = {
      jobId: 'j',
      runId: 'r',
      agentId: 'a',
      chatPoster: { post: vi.fn(() => false) },
      activeLoop: { awaitNextUserMessage },
    };
    const r = await handleAskUser({ question: 'q?' }, ctx);
    expect((r as any).error).toMatch(/chat channel|cannot accept|backing/i);
    // awaitNextUserMessage must NOT be called — bail before awaiting a reply
    // that can never arrive.
    expect(awaitNextUserMessage).not.toHaveBeenCalled();
  });

  it('propagates the rejection message when awaitNextUserMessage rejects (run aborted)', async () => {
    // The only paths that reject are run-abort and "another await already
    // pending" — both terminal. ask_user used to silently fall through on
    // a 5-minute timeout, letting the agent decide on its own; that path
    // no longer exists.
    const ctx = mockCtx({ rejectWith: new Error('awaitNextUserMessage: aborted') });
    const r = await handleAskUser({ question: 'q?' }, ctx);
    expect((r as any).error).toMatch(/aborted/);
  });

  it('blocks indefinitely until the user replies — no silent timeout', async () => {
    // Regression guard for the bug where the agent posted clickable options
    // to chat, the user stepped away, and the agent silently proceeded after
    // 5 minutes. The contract is: ask_user only resolves when the user
    // actually answers (append → awaitNextUserMessage resolves) or when the
    // run is aborted. No timer.
    let resolveReply: ((s: string) => void) | undefined;
    const awaitNextUserMessage = vi.fn(
      (): Promise<string> => new Promise<string>(res => { resolveReply = res; }),
    );
    const ctx: AskUserCtx = {
      jobId: 'j', runId: 'r', agentId: 'a',
      chatPoster: { post: vi.fn(() => true) },
      activeLoop: { awaitNextUserMessage },
    };

    const pending = handleAskUser({ question: 'pick one', options: ['A', 'B'] }, ctx);

    // Race the tool call against a microtask-yielding settle check. If the
    // tool returned without a user reply, the race resolves to 'settled'.
    let settled = false;
    pending.then(() => { settled = true; }).catch(() => { settled = true; });
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(settled).toBe(false);

    // Now the user finally replies. The tool must resolve with that reply.
    resolveReply!('A');
    const result = await pending;
    expect((result as any).userReply).toBe('A');
  });

  it('passes only the jobId to awaitNextUserMessage — no timeout argument', async () => {
    const spy = vi.fn(async () => 'ok');
    const ctx: AskUserCtx = {
      jobId: 'j', runId: 'r', agentId: 'a',
      chatPoster: { post: vi.fn(() => true) },
      activeLoop: { awaitNextUserMessage: spy },
    };
    await handleAskUser({ question: 'q?' }, ctx);
    expect(spy).toHaveBeenCalledWith('j');
    expect(spy.mock.calls[0]?.length).toBe(1);
  });

  // ── Structural enforcement: prose with multiple questions ─────────────────

  it('rejects prose question with 2+ question marks (multi-question prose)', async () => {
    const ctx = mockCtx({ reply: 'irrelevant' });
    const r = await handleAskUser(
      { question: 'What is the schedule? And what format should I use?' },
      ctx,
    );
    expect((r as any).success).toBe(false);
    expect((r as any).error).toMatch(/multiple questions/i);
    expect((r as any).error).toMatch(/questions.*array/i);
    // Must not post to chat — reject before any side effects
    expect(ctx.posted).toHaveLength(0);
  });

  it('rejects numbered-list prose with a question mark', async () => {
    const ctx = mockCtx({ reply: 'irrelevant' });
    const r = await handleAskUser(
      { question: '1. Which platform? 2. What cadence?' },
      ctx,
    );
    expect((r as any).success).toBe(false);
    expect((r as any).error).toMatch(/multiple questions/i);
    expect(ctx.posted).toHaveLength(0);
  });

  it('accepts a single focused prose question (one ? mark)', async () => {
    const ctx = mockCtx({ reply: 'weekly' });
    const r = await handleAskUser(
      { question: 'What posting cadence should I use?' },
      ctx,
    );
    // Must succeed — single question prose is valid
    expect((r as any).error).toBeUndefined();
    expect((r as any).userReply).toBe('weekly');
  });

  it('bypasses prose enforcement when structured questions[] is provided', async () => {
    // Even if the prose intro has 2+ ? chars, the structured batch path is
    // taken — the enforcement only fires when questions[] is absent.
    const ctx = mockCtx({ reply: 'ok' });
    const r = await handleAskUser(
      {
        question: 'Two things: schedule? format?',
        questions: [
          { text: 'Schedule', options: ['daily', 'weekly'] },
          { text: 'Format', options: ['text', 'image'] },
        ],
      },
      ctx,
    );
    expect((r as any).error).toBeUndefined();
    expect((r as any).userReply).toBe('ok');
    const batch = (ctx.postedMetadata[0] as any).questionsBatch;
    expect(batch).toBeDefined();
    expect(batch.questions).toHaveLength(2);
  });

  // ── questions[] batch path ────────────────────────────────────────────────

  it('attaches questionsBatch metadata when questions[] is provided', async () => {
    const ctx = mockCtx({ reply: '**Schedule:** 9am UTC\n**Status:** draft' });
    const r = await handleAskUser(
      {
        question: 'A few questions',
        questions: [
          { text: 'Schedule', options: ['9am UTC', '3pm UTC'] },
          { text: 'Post status', options: ['draft', 'publish'] },
        ],
      },
      ctx,
    );
    expect((r as any).userReply).toBe('**Schedule:** 9am UTC\n**Status:** draft');
    const meta = ctx.postedMetadata[0];
    expect(meta).toBeDefined();
    const batch = (meta as any).questionsBatch;
    expect(batch).toBeDefined();
    // batchId must look like qb_ + 16 hex chars
    expect(batch.batchId).toMatch(/^qb_[0-9a-f]{16}$/);
    expect(batch.questions).toHaveLength(2);
    expect(batch.questions[0].text).toBe('Schedule');
    expect(batch.questions[0].options).toEqual(['9am UTC', '3pm UTC']);
    expect(batch.questions[1].text).toBe('Post status');
    // ids auto-generated when absent
    expect(batch.questions[0].id).toBe('q0');
    expect(batch.questions[1].id).toBe('q1');
  });

  it('preserves explicit ids in questions batch', async () => {
    const ctx = mockCtx({ reply: 'answer' });
    await handleAskUser(
      {
        question: 'Q',
        questions: [{ id: 'schedule', text: 'When to post?', options: ['morning'] }],
      },
      ctx,
    );
    const batch = (ctx.postedMetadata[0] as any).questionsBatch;
    expect(batch.questions[0].id).toBe('schedule');
  });

  it('caps questions batch at 6 entries', async () => {
    const ctx = mockCtx({ reply: 'ok' });
    const questions = Array.from({ length: 10 }, (_, i) => ({ text: `Q${i}` }));
    await handleAskUser({ question: 'many', questions }, ctx);
    const batch = (ctx.postedMetadata[0] as any).questionsBatch;
    expect(batch.questions).toHaveLength(6);
  });

  it('errors when questions array is provided but all entries are blank', async () => {
    const ctx = mockCtx({ reply: 'nope' });
    const r = await handleAskUser(
      { question: 'fallback', questions: [{ text: '  ' }, { text: '' }] },
      ctx,
    );
    expect((r as any).error).toMatch(/no valid entries/i);
  });

  it('does not attach choiceRequest when questions[] is present', async () => {
    const ctx = mockCtx({ reply: 'ok' });
    await handleAskUser(
      {
        question: 'fallback',
        options: ['A', 'B'],
        questions: [{ text: 'Which one?', options: ['A', 'B'] }],
      },
      ctx,
    );
    const meta = ctx.postedMetadata[0] as any;
    // questionsBatch is present, choiceRequest must NOT be set
    expect(meta.questionsBatch).toBeDefined();
    expect(meta.choiceRequest).toBeUndefined();
  });

  it('multiSelect flag is forwarded into the batch', async () => {
    const ctx = mockCtx({ reply: 'ok' });
    await handleAskUser(
      {
        question: 'q',
        questions: [
          { text: 'Days', options: ['Mon', 'Tue', 'Wed'], multiSelect: true },
        ],
      },
      ctx,
    );
    const q = (ctx.postedMetadata[0] as any).questionsBatch.questions[0];
    expect(q.multiSelect).toBe(true);
  });
});
