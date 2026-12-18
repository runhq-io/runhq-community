/**
 * Words a person writes may name a private browser job (http/privacyRegistry.ts `prose`): a task described with a
 * teammate's browser job's id, a chat message quoting a list of job ids. That is mentioning the job, not reaching it,
 * so the deny-by-default guards (http/privacyGuard.ts, the WebSocket frame guard) let it through on the doors that
 * declare those words — while every id such a door is sent under a known key, and any private id outside its words,
 * is still refused. Over the real HTTP stack and WebSocket server.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createWsServer, type WsServer } from '../../ws/server.js';
import { closeDb } from '../../db/index.js';
import { privacyHarness, memberAuth, h, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

let httpServer: Server | null = null;
let wsServer: WsServer | null = null;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  await wsServer?.close();
  wsServer = null;
  if (httpServer) await new Promise<void>((r) => httpServer!.close(() => r()));
  httpServer = null;
  closeDb();
});

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!cond()) throw new Error('timed out');
}

async function connect(t: PrivacyHarness, token: string) {
  httpServer = createServer();
  await new Promise<void>((r) => httpServer!.listen(0, '127.0.0.1', r));
  const port = (httpServer.address() as AddressInfo).port;
  wsServer = createWsServer({
    httpServer,
    agentService: t.agentService,
    channelService: t.channelService,
    roleService: t.roleService,
    jobService: t.jobService,
    authMode: 'cloud',
    serverId: t.config.serverId,
    onAuthenticate: (tok, network) => memberAuth.authenticate(tok, network),
    privacy: t.privacy,
  } as Parameters<typeof createWsServer>[0]);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(ws);
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  const inbox: Array<Record<string, unknown>> = [];
  ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
  ws.send(JSON.stringify({ type: 'auth', token }));
  await waitFor(() => inbox.some((m) => m.type === 'auth:result'));
  /** Send a frame; what came back within 150 ms. */
  return async (frame: Record<string, unknown>) => {
    const from = inbox.length;
    ws.send(JSON.stringify(frame));
    await new Promise((r) => setTimeout(r, 150));
    return inbox.slice(from);
  };
}

const privateRefusals = (frames: Array<Record<string, unknown>>) => frames.filter((f) => f.code === 'JOB_PRIVATE');

/** What the reporter pasted: a team job's link, then an object listing the project's jobs, a teammate's private one among them. */
function pasted(t: PrivacyHarness): string {
  return `not sure why but I can't send this object in this formatted chat.\njob: /jobs/${t.teamJob.id}\n\nthe object:\n`
    + JSON.stringify({ jobIds: [t.teamJob.id, t.job.id] }, null, 2);
}

describe('a private job named in words a person wrote', () => {
  it('files a task whose title and description name it (POST /api/todos)', async () => {
    const t = await privacyHarness();
    const res = await t.app.request('/api/todos', {
      method: 'POST',
      headers: h(DAVE),
      body: JSON.stringify({ projectId: t.job.projectId, title: `Debug ${t.job.id}`, description: pasted(t) }),
    });
    // No todo service in the harness: past the guard, the route answers 503.
    expect(res.status).toBe(503);
  });

  it('starts a job whose command names it (POST /api/jobs)', async () => {
    const t = await privacyHarness();
    const res = await t.start(DAVE, { command: pasted(t) });
    expect(res.status).toBe(201);
  });

  it('still refuses its ids under a known key, or outside the words, on those same doors', async () => {
    const t = await privacyHarness();
    const filedIn = await t.app.request('/api/todos', {
      method: 'POST',
      headers: h(DAVE),
      body: JSON.stringify({ channelId: t.job.channelId, description: 'a task in their job' }),
    });
    expect(filedIn.status).toBe(403);
    const keyInWords = await t.app.request('/api/todos', {
      method: 'POST',
      headers: h(DAVE),
      body: JSON.stringify({ projectId: t.job.projectId, description: { jobId: t.job.id } }),
    });
    expect(keyInWords.status).toBe(403);
    const besideWords = await t.app.request('/api/todos', {
      method: 'POST',
      headers: h(DAVE),
      body: JSON.stringify({ projectId: t.job.projectId, description: 'fine', target: t.job.id }),
    });
    expect(besideWords.status).toBe(403);
    // A door that declares no words still refuses the id anywhere in its body.
    const undeclared = await t.app.request('/api/logs/client', { method: 'POST', headers: h(DAVE), body: JSON.stringify({ note: pasted(t) }) });
    expect(undeclared.status).toBe(403);
  });

  it('sends a chat message naming it (claude:send text and content, chat:send)', async () => {
    const t = await privacyHarness();
    const ask = await connect(t, DAVE);
    // The team's job's own conversation: the frame's sessionId is the team job's, its text names the private one.
    expect(privateRefusals(await ask({ type: 'claude:send', sessionId: t.teamJob.channelId, text: pasted(t) }))).toEqual([]);
    expect(privateRefusals(await ask({ type: 'claude:send', sessionId: t.teamJob.channelId, content: [{ type: 'text', text: pasted(t) }] }))).toEqual([]);
    const sent = await ask({ type: 'chat:send', channelId: t.teamJob.channelId, content: pasted(t) });
    expect(privateRefusals(sent)).toEqual([]);
    // Its own conversation is still its member's alone, whatever the words say.
    expect(privateRefusals(await ask({ type: 'claude:send', sessionId: t.job.channelId, text: 'hello' }))).toHaveLength(1);
    // And a private id outside the words is still refused.
    expect(privateRefusals(await ask({ type: 'claude:send', sessionId: t.teamJob.channelId, text: 'hi', extra: t.job.id }))).toHaveLength(1);
  });
});
