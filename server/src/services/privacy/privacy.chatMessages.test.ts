/**
 * A private browser job's chat messages are its member's alone, over the real WebSocket server and HTTP stack:
 *  - `chat:delete` / `chat:edit` resolve the message to its channel (RoleService, the private-job rule included) with
 *    no owner shortcut, and answer the same whether the message is refused or does not exist;
 *  - the deny-by-default guards resolve `messageId` to its private job;
 *  - an administrator's server-wide purge (POST /api/chat/purge-user-messages) leaves a private job's chat alone.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createWsServer, type WsServer } from '../../ws/server.js';
import { closeDb } from '../../db/index.js';
import { privacyHarness, memberAuth, h, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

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

async function wsStack(t: PrivacyHarness) {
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
    onAuthenticate: (token, network) => memberAuth.authenticate(token, network),
    privacy: t.privacy,
  } as Parameters<typeof createWsServer>[0]);
  const connect = async (token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(ws);
    await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
    const inbox: Array<Record<string, unknown>> = [];
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.send(JSON.stringify({ type: 'auth', token }));
    await waitFor(() => inbox.some((m) => m.type === 'auth:result'));
    ws.send(JSON.stringify({ type: 'subscribe', channels: ['chat'] }));
    await waitFor(() => inbox.some((m) => m.type === 'subscribed'));
    /** Send a frame and return the next error answered (or null when none came). */
    const ask = async (frame: Record<string, unknown>) => {
      const from = inbox.length;
      ws.send(JSON.stringify(frame));
      await new Promise((r) => setTimeout(r, 150));
      return inbox.slice(from);
    };
    return { ask };
  };
  return { connect };
}

async function waitFor(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  if (!cond()) throw new Error('timed out');
}

describe('a private job’s chat messages', () => {
  it('refuses chat:delete and chat:edit on a private job’s message (the owner included, shared or not), saying no more than for a missing one', async () => {
    const t = await privacyHarness();
    const msg = t.channelService.addChatMessage(t.job.channelId, 'charlie', 'charlie', 'my bank code is 1234');
    // The team reads it: the owner may view its channel, and the old `isOwner ||` shortcut let them delete.
    const { connect } = await wsStack(t);
    const owner = await connect(OWNER);
    const dave = await connect(DAVE);
    for (const client of [owner, dave]) {
      const refused = await client.ask({ type: 'chat:delete', messageId: msg.id });
      const missing = await client.ask({ type: 'chat:delete', messageId: 'chmsg_does_not_exist' });
      expect(refused).toEqual(missing);
      expect(refused).toEqual([{ type: 'error', message: 'Message not found', code: 'CHAT_ERROR' }]);
      const edited = await client.ask({ type: 'chat:edit', messageId: msg.id, content: 'pwned' });
      expect(edited).toEqual(await client.ask({ type: 'chat:edit', messageId: 'chmsg_does_not_exist', content: 'pwned' }));
    }
    const meta = t.channelService.getChatMessageMeta(msg.id)!;
    expect(meta.deleted).toBe(false);
    expect(t.channelService.getChatMessages(t.job.channelId, { limit: 10 }).map((m) => m.content)).toEqual(['my bank code is 1234']);
    // Its member deletes their own.
    const charlie = await connect(CHARLIE);
    const own = await charlie.ask({ type: 'chat:delete', messageId: msg.id });
    expect(own.some((m) => m.type === 'chat:message_deleted')).toBe(true);
  });

  it('lets the owner delete a team channel’s message (RoleService’s own owner bypass, no shortcut needed)', async () => {
    const t = await privacyHarness();
    const msg = t.channelService.addChatMessage(t.teamJob.channelId, 'dave', 'dave', 'hello');
    const { connect } = await wsStack(t);
    const owner = await connect(OWNER);
    const answer = await owner.ask({ type: 'chat:delete', messageId: msg.id });
    expect(answer.some((m) => m.type === 'chat:message_deleted')).toBe(true);
  });

  it('the HTTP guard resolves a messageId to its private job', async () => {
    const t = await privacyHarness();
    const msg = t.channelService.addChatMessage(t.job.channelId, 'charlie', 'charlie', 'secret');
    const res = await t.app.request('/api/jobs/reorder', { method: 'POST', headers: h(OWNER), body: JSON.stringify({ messageId: msg.id }) });
    expect(res.status).toBe(403);
  });

  it('an administrator’s purge of a user’s messages leaves a private job’s chat alone', async () => {
    const t = await privacyHarness();
    t.channelService.addChatMessage(t.job.channelId, 'charlie', 'charlie', 'private one');
    t.channelService.addChatMessage(t.teamJob.channelId, 'charlie', 'charlie', 'team one');
    const res = await t.app.request('/api/chat/purge-user-messages', { method: 'POST', headers: h(OWNER), body: JSON.stringify({ userId: 'charlie' }) });
    expect(res.status).toBe(200);
    expect((await res.json()).deleted).toBe(1);
    expect(t.channelService.getChatMessages(t.job.channelId, { limit: 10 }).map((m) => m.content)).toEqual(['private one']);
    expect(t.channelService.getChatMessages(t.teamJob.channelId, { limit: 10 })).toEqual([]);
  });
});
