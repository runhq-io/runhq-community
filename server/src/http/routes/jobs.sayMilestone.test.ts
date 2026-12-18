import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import { registerLiveChatPostRoutes } from './jobs.js';

const SECRET = 'sek';
const tok = (job: string) => createJobReadyToken(job, SECRET);

/** The edition's live sessions: `session` is what `find` answers for the job's channel. */
function fakeLiveSessions(sent: any[], session: { conversationId: string } | null = { conversationId: 'conv1' }) {
  return {
    find: vi.fn(async () => session),
    forward: vi.fn(async (message: any) => { sent.push(message); return true; }),
  };
}

function makeApp(over: any = {}, session?: { conversationId: string } | null) {
  const sent: any[] = [];
  const chatWrites: any[] = [];
  const convWrites: any[] = [];
  const emitted: any[] = [];
  const activity: any[] = [];
  const screenCalls: any[] = [];
  const api = new Hono();
  registerLiveChatPostRoutes(api, {
    jobReadyTokenSecret: SECRET,
    jobService: { get: (id: string) => (id === 'job1' ? { id: 'job1', channelId: 'ch1', todoId: 'task_9' } : null) } as any,
    screen: async (_job: any, raw: string, mode: string) => { screenCalls.push({ raw, mode }); return { outcome: 'cleared', text: raw, reasons: [] }; },
    resolveCanonicalTaskId: async () => 'canon_1',
    addActivity: async (canonicalTaskId: string, text: string) => { activity.push({ canonicalTaskId, text }); },
    agentIdentity: () => ({ agentId: 'agent_1', agentName: 'Coder' }),
    channelService: {
      addChatMessage: (channelId: string, userId: string, userName: string, content: string) => { const m = { id: 'm1', channelId, userId, userName, content }; chatWrites.push(m); return m as any; },
      addConversationMessage: (channelId: string, role: string, content: string, metadata: any) => { const m = { id: 'cm1', channelId, role, content, metadata }; convWrites.push(m); return m as any; },
    } as any,
    eventBus: { emit: (type: string, channelId: string, message: unknown) => { emitted.push({ type, channelId, message }); } },
    liveSessions: fakeLiveSessions(sent, session),
    ...over,
  });
  const app = new Hono();
  app.route('/api', api);
  return { app, sent, chatWrites, convWrites, emitted, activity, screenCalls };
}

describe('POST /api/jobs/:id/say', () => {
  it('agent-backed job: delivers an assistant message to the agent conversation + emits agent:message (widget mirror is automatic)', async () => {
    const { app, sent, convWrites, chatWrites, emitted, screenCalls } = makeApp();
    const res = await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'On it — adding dark mode now.' }),
    });
    expect(await res.json()).toEqual({ ok: true, delivered: true });
    // Written to the AGENT CONVERSATION (what the live chat view renders), not the team chat.
    expect(convWrites).toEqual([{ id: 'cm1', channelId: 'ch1', role: 'assistant', content: 'On it — adding dark mode now.', metadata: { senderId: 'agent_1', senderName: 'Coder' } }]);
    expect(chatWrites).toEqual([]);
    expect(emitted).toEqual([{ type: 'agent:message', channelId: 'ch1', message: { id: 'cm1', role: 'assistant', content: 'On it — adding dark mode now.', senderId: 'agent_1', senderName: 'Coder' } }]);
    // No explicit widget forward — attachLiveCoderMirror handles agent:message.
    expect(sent).toEqual([]);
    // Screened with the relaxed conversational policy.
    expect(screenCalls).toEqual([{ raw: 'On it — adding dark mode now.', mode: 'conversational' }]);
  });

  it('agent-less job: falls back to the channel team chat + explicit widget forward', async () => {
    const { app, sent, convWrites, chatWrites, emitted } = makeApp({ agentIdentity: () => ({ agentId: null, agentName: 'Coder' }) });
    const res = await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Working on it.' }),
    });
    expect(await res.json()).toEqual({ ok: true, forwarded: true });
    expect(convWrites).toEqual([]);
    expect(chatWrites).toEqual([{ id: 'm1', channelId: 'ch1', userId: 'agent', userName: 'Coder', content: 'Working on it.' }]);
    expect(emitted).toEqual([{ type: 'chat:message', channelId: 'ch1', message: chatWrites[0] }]);
    // The chat row id is the forward's stable dedup key; the session found is the one forwarded to.
    expect(sent).toEqual([{ channelId: 'ch1', canonicalTaskId: 'canon_1', kind: 'agent_message', text: 'Working on it.', originId: 'm1', conversationId: 'conv1' }]);
  });

  it('does NOT write an activity row (that is /milestone)', async () => {
    const { app, activity } = makeApp();
    await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(activity).toEqual([]);
  });

  it('422s a blocked message and does not write or forward', async () => {
    const { app, sent, convWrites, chatWrites } = makeApp({ screen: async () => ({ outcome: 'blocked', text: '', reasons: ['contains a secret'] }) });
    const res = await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'token sk-123' }),
    });
    expect(res.status).toBe(422);
    expect(convWrites).toEqual([]);
    expect(chatWrites).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('503s (transient, NOT a 422 rewrite) when screening is unavailable; does not write or forward', async () => {
    const { app, sent, convWrites, chatWrites } = makeApp({ screen: async () => ({ outcome: 'unavailable', text: '', reasons: ['screening temporarily unavailable'] }) });
    const res = await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'On it — adding dark mode now.' }),
    });
    expect(res.status).toBe(503);
    const body = await res.json();
    const err = String(body.error).toLowerCase();
    // Honest transient signal: tells the agent NOT to rephrase (rewording can't
    // clear an outage) and is not the blocked-style "rephrase in plain language".
    expect(err).toContain('do not rephrase');
    expect(err).not.toContain('rephrase in plain language');
    expect(err).toContain('unavailable');
    expect(convWrites).toEqual([]);
    expect(chatWrites).toEqual([]);
    expect(sent).toEqual([]);
  });

  describe('screens only what a customer can read', () => {
    // The screen a real job runs judges a file path unsafe — the reply the coder
    // in the report had blocked twice on a member's own ticket.
    const pathScreen = (calls: string[]) => async (_job: any, raw: string) => {
      calls.push(raw);
      return /\.ts\b/.test(raw)
        ? { outcome: 'blocked' as const, text: '', reasons: ['mentions a file path'] }
        : { outcome: 'cleared' as const, text: raw, reasons: [] };
    };
    const say = (app: any, message: string) => app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });

    it("a member's own ticket (no live session): posts to the team as written, unscreened", async () => {
      const calls: string[] = [];
      const sent: any[] = [];
      const liveSessions = fakeLiveSessions(sent, null);
      const { app, convWrites } = makeApp({ screen: pathScreen(calls), liveSessions });
      const res = await say(app, 'Both files now hold the merged changes, including packages/core/src/prompts.ts.');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, delivered: true });
      expect(calls).toEqual([]);
      expect(convWrites.map((w: any) => w.content)).toEqual(['Both files now hold the merged changes, including packages/core/src/prompts.ts.']);
      expect(liveSessions.find).toHaveBeenCalledWith({ channelId: 'ch1', canonicalTaskId: 'canon_1' });
      expect(sent).toEqual([]);
    });

    it('a ticket with a live session: screened', async () => {
      const calls: string[] = [];
      const { app, convWrites } = makeApp({ screen: pathScreen(calls) }, { conversationId: 'conv_be' });
      const res = await say(app, 'Fixed packages/core/src/prompts.ts.');
      expect(res.status).toBe(422);
      expect(calls).toEqual(['Fixed packages/core/src/prompts.ts.']);
      expect(convWrites).toEqual([]);
    });

    it('a job with no edition live sessions at all: posts to the team as written, unscreened', async () => {
      const calls: string[] = [];
      const { app, convWrites } = makeApp({ screen: pathScreen(calls), liveSessions: undefined });
      const res = await say(app, 'Fixed packages/core/src/prompts.ts.');
      expect(await res.json()).toEqual({ ok: true, delivered: true });
      expect(calls).toEqual([]);
      expect(convWrites.map((w: any) => w.content)).toEqual(['Fixed packages/core/src/prompts.ts.']);
    });

    it('agent-less job with no live session: writes the team chat and forwards nowhere', async () => {
      const calls: string[] = [];
      const sent: any[] = [];
      const liveSessions = fakeLiveSessions(sent, null);
      const { app, chatWrites } = makeApp({
        screen: pathScreen(calls),
        agentIdentity: () => ({ agentId: null, agentName: 'Coder' }),
        liveSessions,
      });
      const res = await say(app, 'Edited server/src/index.ts.');
      expect(await res.json()).toEqual({ ok: true, forwarded: false });
      expect(calls).toEqual([]);
      expect(chatWrites.map((w: any) => w.content)).toEqual(['Edited server/src/index.ts.']);
      // One lookup decides the audience; the unscreened text is never offered to a second one.
      expect(liveSessions.find).toHaveBeenCalledTimes(1);
      expect(liveSessions.forward).not.toHaveBeenCalled();
    });
  });

  it('rejects a bad token (403)', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/jobs/job1/say', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': 'wrong', 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(403);
  });
});

describe('POST /api/jobs/:id/milestone', () => {
  it('writes an agent_update activity row only (no channel write, no live-session forward), screened with status policy', async () => {
    const { app, sent, chatWrites, convWrites, activity, screenCalls } = makeApp();
    const res = await app.request('/api/jobs/job1/milestone', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Reproduced the issue.' }),
    });
    expect(await res.json()).toEqual({ ok: true });
    expect(activity).toEqual([{ canonicalTaskId: 'canon_1', text: 'Reproduced the issue.' }]);
    expect(chatWrites).toEqual([]);
    expect(convWrites).toEqual([]);
    expect(sent).toEqual([]);
    expect(screenCalls).toEqual([{ raw: 'Reproduced the issue.', mode: 'status' }]);
  });

  it('422s a blocked milestone', async () => {
    const { app, activity } = makeApp({ screen: async () => ({ outcome: 'blocked', text: '', reasons: ['nope'] }) });
    const res = await app.request('/api/jobs/job1/milestone', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x' }),
    });
    expect(res.status).toBe(422);
    expect(activity).toEqual([]);
  });

  it('503s (transient) an unavailable milestone; does not persist', async () => {
    const { app, activity } = makeApp({ screen: async () => ({ outcome: 'unavailable', text: '', reasons: ['screening temporarily unavailable'] }) });
    const res = await app.request('/api/jobs/job1/milestone', {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': tok('job1'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'x' }),
    });
    expect(res.status).toBe(503);
    expect(activity).toEqual([]);
  });
});
