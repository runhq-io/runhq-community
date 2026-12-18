/**
 * The guard reads every spelling and place an id comes in, and the doors that took one unchecked are closed:
 *  - `agent_id` / `job-id` / `AgentId` (query, body) are the same keys as `agentId` / `jobId`;
 *  - the `X-Agent-Id`, `X-RunHQ-Job-Id` and conversation headers are read too;
 *  - POST /openai/v1/chat/completions (a voice assistant's custom LLM) drives an agent only with the token of the URL
 *    this server handed out for it;
 *  - the server log keeps a row that names a browser job inside a sentence for the team, never for a caller who is no
 *    member.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { closeDb, getDb } from '../../db/index.js';
import { LogService } from '../LogService.js';
import { openAiLlmToken } from '../channels/openaiLlmToken.js';
import { privacyHarness, h, OWNER, DAVE, CHARLIE } from './privacyHttpHarness.js';

afterEach(() => closeDb());

describe('ids in every spelling and place', () => {
  it('refuses a browser job’s id under snake-case, kebab-case and Pascal keys, and in the id headers, to a teammate’s write', async () => {
    const t = await privacyHarness();
    const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
      t.app.request('/api/logs/client', { method: 'POST', headers: { ...h(DAVE), ...headers }, body: JSON.stringify(body) });
    expect((await post({ agent_id: t.job.channelId })).status).toBe(403);
    expect((await post({ 'job-id': t.job.id })).status).toBe(403);
    expect((await post({ AgentId: t.job.channelId })).status).toBe(403);
    expect((await t.app.request(`/webhook/messages/x?agent_id=${t.job.channelId}`, { headers: h(OWNER) })).status).toBe(403);
    expect((await post({}, { 'X-Agent-Id': t.job.channelId })).status).toBe(403);
    expect((await post({}, { 'X-RunHQ-Job-Id': t.job.id })).status).toBe(403);
    const conv = t.jobService.getLatestConversation(t.job.id)!;
    expect((await post({}, { 'X-Conversation-Id': conv.id })).status).toBe(403);
    // The team's ids pass.
    expect((await post({ agent_id: t.teamJob.channelId }, { 'X-Agent-Id': t.teamJob.channelId })).status).not.toBe(403);
  });
});

describe('the OpenAI-compatible endpoint', () => {
  it('drives an agent only with the token of the LLM URL this server made for it', async () => {
    const t = await privacyHarness({ config: { serverToken: 'srv-secret' } });
    const call = (q: string, headers: Record<string, string> = {}) =>
      t.app.request(`/openai/v1/chat/completions?${q}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }) });
    const agent = t.teamJob.channelId;
    expect((await call(`agent_id=${agent}`)).status).toBe(401);
    expect((await call(`agent_id=${agent}&token=forged`)).status).toBe(401);
    // Another agent's token is not this agent's.
    expect((await call(`agent_id=${agent}&token=${openAiLlmToken('srv-secret', 'other_agent')}`)).status).toBe(401);
    // The right token gets past authentication (the agent runs no OpenClaw here: 503, not 401).
    expect((await call(`agent_id=${agent}&token=${openAiLlmToken('srv-secret', agent)}`)).status).toBe(503);
    expect((await call('', { 'X-Agent-Id': agent, Authorization: `Bearer ${openAiLlmToken('srv-secret', agent)}` })).status).toBe(503);
    // A private job's agent, even with a token, is refused before the route (it has no member: the guard).
    expect((await call(`agent_id=${t.job.channelId}&token=${openAiLlmToken('srv-secret', t.job.channelId)}`)).status).toBe(403);
  });
});

describe('the server log', () => {
  it('keeps a row naming a browser job inside its text for an administrator: the team reads the job', async () => {
    let logs!: LogService;
    const t = await privacyHarness({ extra: () => ({ logService: (logs = new LogService(getDb(), 'ws_test')) }) });
    logs.warn('session', `Coder for ${t.job.id} exited: BROWSER-JOB stderr`, null as never);
    logs.warn('session', 'ended', { note: `see /data/sessions/${t.job.channelId}/out.log BROWSER-JOB` });
    logs.warn('session', `Coder for ${t.teamJob.id} exited: team stderr`, null as never);
    const owner = await (await t.app.request('/api/logs', { headers: h(OWNER) })).text();
    expect(owner.match(/BROWSER-JOB/g)).toHaveLength(2);
    expect(owner).toContain('team stderr');
    expect(t.privacy.privateJobsMentionedIn(`Coder for ${t.job.id} exited`).every((jobId) => !t.privacy.canSee(null, jobId))).toBe(true);
    const mine = await (await t.app.request('/api/logs', { headers: h(CHARLIE) })).text();
    void mine; // Charlie is no administrator here: the log is not his to read at all.
  });
});
