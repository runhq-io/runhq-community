/**
 * The socket's side of chat @mentions and chat turns (`/agent`, the dock).
 *
 *  - `chat:send` persists + broadcasts as always, THEN hands the message to
 *    the mention notifier and — for `/agent …` — to the assistant, without
 *    awaiting the turn (the per-client message queue would otherwise stall
 *    on the very tool result the turn waits for).
 *  - `assistant:send` runs a direct turn as the socket's user, with the
 *    token the socket authenticated with; `assistant:tool_result` settles a
 *    bridged tool call.
 *  - Neither is reachable unauthenticated.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, Server } from 'http';
import { WebSocket } from 'ws';
import { createWsServer, WsServer } from './server.js';
import { AgentService } from '../services/AgentService.js';
import { ChannelService } from '../services/ChannelService.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import type { ServerMessage } from '@runhq/server-protocol';

function createTestClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function collectMessages(ws: WebSocket, count: number, timeout = 1500): Promise<ServerMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: ServerMessage[] = [];
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${count} messages, got ${messages.length}`)), timeout);
    const handler = (data: any) => {
      messages.push(JSON.parse(data.toString()));
      if (messages.length >= count) { clearTimeout(timer); ws.off('message', handler); resolve(messages); }
    };
    ws.on('message', handler);
  });
}

const settle = () => new Promise((r) => setTimeout(r, 60));

describe('WS — chat mentions and the assistant', () => {
  let httpServer: Server;
  let wsServer: WsServer;
  let port: number;
  let agentService: AgentService;
  let channelService: ChannelService;
  let channelId: string;

  beforeEach(async () => {
    port = 4100 + Math.floor(Math.random() * 900);
    httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(port, resolve));
    initDb({ path: ':memory:' });
    channelService = new ChannelService(getDb());
    agentService = new AgentService(getDb(), channelService);
    channelId = channelService.create({ name: 'general', serverId: 'srv_1', enabledFeatures: ['chat'] }).id;
  });

  afterEach(async () => {
    await wsServer?.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    closeDb();
  });

  async function connect(token: string): Promise<WebSocket> {
    const client = await createTestClient(port);
    client.send(JSON.stringify({ type: 'auth', token }));
    await collectMessages(client, 2); // auth:result + presence:update
    client.send(JSON.stringify({ type: 'subscribe', channels: ['chat'] }));
    await collectMessages(client, 1); // subscribed
    return client;
  }

  function makeServer(deps: Partial<Parameters<typeof createWsServer>[0]>) {
    wsServer = createWsServer({
      httpServer,
      agentService,
      channelService,
      authMode: 'token',
      serverId: 'srv_1',
      onAuthenticate: async (token) =>
        token === 'ada-token'
          ? { success: true, userId: 'u_ada', userName: 'Ada', isOwner: true }
          : { success: false, error: 'Invalid token' },
      ...deps,
    });
  }

  it('chat:send notifies mentions and summons the assistant for /agent, after persisting the message', async () => {
    const mentionNotifier = { onMessage: vi.fn() };
    const assistantService = { runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })), resolveClientTool: vi.fn() };
    makeServer({ chatMentionNotifier: mentionNotifier, assistantService: assistantService as any });

    const client = await connect('ada-token');
    client.send(JSON.stringify({ type: 'chat:send', channelId, content: '/agent ping <@u_bob> about the deploy' }));
    const [echo] = await collectMessages(client, 1);
    await settle();

    // The command is a real message everyone sees.
    expect(echo).toMatchObject({ type: 'chat:message', channelId, message: { content: '/agent ping <@u_bob> about the deploy', userId: 'u_ada' } });
    expect(mentionNotifier.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: channelId, name: 'general' }),
      expect.objectContaining({ content: '/agent ping <@u_bob> about the deploy' }),
    );
    expect(assistantService.runTurn).toHaveBeenCalledWith({
      requester: { clientId: expect.any(String), userId: 'u_ada', userName: 'Ada', isOwner: true, authToken: 'ada-token' },
      source: { kind: 'room', channelId, context: null },
      text: 'ping <@u_bob> about the deploy',
    });
    client.close();
  });

  // An agent chat (born from the pane's Agent Chat, `assistant` feature):
  // every human message is for the assistant, no `/agent` needed — and the
  // message itself, not a parsed command, is what it answers.
  it('in an agent chat room a plain message summons the assistant with the message as the text', async () => {
    const assistantService = { runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })), resolveClientTool: vi.fn() };
    makeServer({ assistantService: assistantService as any });
    const agentChatId = channelService.create({ name: 'how-do-i-add-users', serverId: 'srv_1', enabledFeatures: ['chat', 'assistant'] }).id;

    const client = await connect('ada-token');
    client.send(JSON.stringify({ type: 'chat:send', channelId: agentChatId, content: 'How do I add users?' }));
    await collectMessages(client, 1);
    await settle();

    expect(assistantService.runTurn).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'room', channelId: agentChatId, context: null },
      text: 'How do I add users?',
    }));
    client.close();
  });

  // The dock's agent chats ARE rooms, so a room turn must carry the sender's
  // viewing context too — it used to be dropped for every kind but `direct`,
  // which left every dock message blind to the page it was sent from. The
  // context is the sender's alone: it never reaches the persisted message or
  // the broadcast everyone else sees.
  it('a room turn carries what the sender had on screen, and the message itself does not', async () => {
    const assistantService = { runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })), resolveClientTool: vi.fn() };
    makeServer({ assistantService: assistantService as any });
    const agentChatId = channelService.create({ name: 'deploy-help', serverId: 'srv_1', enabledFeatures: ['chat', 'assistant'] }).id;

    const client = await connect('ada-token');
    client.send(JSON.stringify({
      type: 'chat:send',
      channelId: agentChatId,
      content: 'why is this stuck?',
      context: {
        view: { kind: 'job', projectId: 'p1', jobId: 'j1' },
        label: 'Webapp › Jobs › fix login',
        projectName: 'Webapp',
        jobName: 'fix login',
        pathname: '/server/srv_1/project/p1/jobs/j1',
        junk: 'ignored',
      },
    }));
    const [echo] = await collectMessages(client, 1);
    await settle();

    expect(assistantService.runTurn).toHaveBeenCalledWith(expect.objectContaining({
      source: {
        kind: 'room',
        channelId: agentChatId,
        context: {
          view: { kind: 'job', projectId: 'p1', jobId: 'j1' },
          label: 'Webapp › Jobs › fix login',
          projectName: 'Webapp',
          jobName: 'fix login',
          pathname: '/server/srv_1/project/p1/jobs/j1',
        },
      },
      text: 'why is this stuck?',
    }));
    expect(echo).toMatchObject({ type: 'chat:message', message: { content: 'why is this stuck?' } });
    expect(JSON.stringify(echo)).not.toContain('Webapp › Jobs');
    client.close();
  });

  it('refuses a made-up surface rather than passing it into the prompt', async () => {
    const assistantService = { runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })), resolveClientTool: vi.fn() };
    makeServer({ assistantService: assistantService as any });
    const agentChatId = channelService.create({ name: 'odd', serverId: 'srv_1', enabledFeatures: ['chat', 'assistant'] }).id;

    const client = await connect('ada-token');
    client.send(JSON.stringify({
      type: 'chat:send',
      channelId: agentChatId,
      content: 'hi',
      context: { view: { kind: 'shell', cmd: 'rm -rf /' }, label: 'Dashboard' },
    }));
    await collectMessages(client, 1);
    await settle();

    expect(assistantService.runTurn).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'room', channelId: agentChatId, context: { view: null, label: 'Dashboard', projectName: null, jobName: null } },
    }));
    client.close();
  });

  it('a plain message in an ordinary room notifies mentions but never summons the assistant', async () => {
    const mentionNotifier = { onMessage: vi.fn() };
    const assistantService = { runTurn: vi.fn(), resolveClientTool: vi.fn() };
    makeServer({ chatMentionNotifier: mentionNotifier, assistantService: assistantService as any });

    const client = await connect('ada-token');
    client.send(JSON.stringify({ type: 'chat:send', channelId, content: 'hello <@u_bob>' }));
    await collectMessages(client, 1);
    await settle();

    expect(mentionNotifier.onMessage).toHaveBeenCalledTimes(1);
    expect(assistantService.runTurn).not.toHaveBeenCalled();
    client.close();
  });

  it('assistant:send runs a direct turn as the socket user with its token and context; assistant:tool_result settles a call', async () => {
    const assistantService = { runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })), resolveClientTool: vi.fn(() => true) };
    makeServer({ assistantService: assistantService as any });

    const client = await connect('ada-token');
    client.send(JSON.stringify({
      type: 'assistant:send',
      text: '  how do I add users?  ',
      context: {
        view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' },
        label: 'Webapp › Jobs',
        projectName: 'Webapp',
        pathname: '/server/srv_1/project/p1/jobs',
        junk: 'ignored',
      },
    }));
    await settle();
    expect(assistantService.runTurn).toHaveBeenCalledWith({
      requester: { clientId: expect.any(String), userId: 'u_ada', userName: 'Ada', isOwner: true, authToken: 'ada-token' },
      source: {
        kind: 'direct',
        context: {
          view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' },
          label: 'Webapp › Jobs',
          projectName: 'Webapp',
          jobName: null,
          pathname: '/server/srv_1/project/p1/jobs',
        },
      },
      text: 'how do I add users?',
    });

    client.send(JSON.stringify({ type: 'assistant:tool_result', turnId: 't1', toolUseId: 'tu1', ok: true, result: { path: '/x' } }));
    await settle();
    expect(assistantService.resolveClientTool).toHaveBeenCalledWith('t1', 'tu1', true, { path: '/x' });
    client.close();
  });

  it('rejects an empty assistant message and an unauthenticated sender', async () => {
    const assistantService = { runTurn: vi.fn(), resolveClientTool: vi.fn() };
    makeServer({ assistantService: assistantService as any });

    const client = await connect('ada-token');
    client.send(JSON.stringify({ type: 'assistant:send', text: '   ' }));
    const [err] = await collectMessages(client, 1);
    expect(err).toMatchObject({ type: 'error', code: 'ASSISTANT_ERROR' });
    expect(assistantService.runTurn).not.toHaveBeenCalled();
    client.close();

    const stranger = await createTestClient(port);
    stranger.send(JSON.stringify({ type: 'assistant:send', text: 'hi' }));
    const [denied] = await collectMessages(stranger, 1);
    expect(denied).toMatchObject({ type: 'error', code: 'NOT_AUTHENTICATED' });
    stranger.close();
  });

  /**
   * The socket's token is the credential the server acts with on the user's
   * behalf — the assistant's cloud reads are made with it. It used to be
   * frozen at connect time, so once the (short-lived) server-session token it
   * carried expired, every one of those reads failed and stayed failed until
   * the tab was reloaded. `auth:refresh` swaps the credential in place.
   */
  describe('auth:refresh', () => {
    const TOKENS: Record<string, { userId: string; userName: string; isOwner: boolean }> = {
      'ada-token': { userId: 'u_ada', userName: 'Ada', isOwner: true },
      'ada-token-v2': { userId: 'u_ada', userName: 'Ada', isOwner: true },
      'bob-token': { userId: 'u_bob', userName: 'Bob', isOwner: false },
    };
    const onAuthenticate = async (token?: string) => {
      const hit = token ? TOKENS[token] : undefined;
      return hit ? { success: true as const, ...hit } : { success: false as const, error: 'Invalid token' };
    };

    /** The token the next assistant turn from this socket would carry. */
    async function tokenCarriedBy(client: WebSocket, runTurn: ReturnType<typeof vi.fn>): Promise<unknown> {
      runTurn.mockClear();
      client.send(JSON.stringify({ type: 'assistant:send', text: 'what is our traffic?' }));
      await settle();
      return runTurn.mock.calls[0]?.[0]?.requester?.authToken;
    }

    function serverWithAssistant() {
      const assistantService = {
        runTurn: vi.fn(async () => ({ turnId: 't', status: 'done', reply: 'ok', actions: [] })),
        resolveClientTool: vi.fn(),
      };
      makeServer({ assistantService: assistantService as any, onAuthenticate });
      return assistantService;
    }

    it('swaps the token the socket acts with, without a reconnect', async () => {
      const assistantService = serverWithAssistant();
      const client = await connect('ada-token');

      expect(await tokenCarriedBy(client, assistantService.runTurn)).toBe('ada-token');

      client.send(JSON.stringify({ type: 'auth:refresh', token: 'ada-token-v2' }));
      await settle();

      expect(await tokenCarriedBy(client, assistantService.runTurn)).toBe('ada-token-v2');
      client.close();
    });

    it('keeps the working token when the refresh is rejected', async () => {
      const assistantService = serverWithAssistant();
      const client = await connect('ada-token');

      client.send(JSON.stringify({ type: 'auth:refresh', token: 'expired-nonsense' }));
      await settle();

      expect(await tokenCarriedBy(client, assistantService.runTurn)).toBe('ada-token');
      client.close();
    });

    // A live socket must not be able to become someone else mid-session.
    it('refuses a valid token belonging to a different user', async () => {
      const assistantService = serverWithAssistant();
      const client = await connect('ada-token');

      client.send(JSON.stringify({ type: 'auth:refresh', token: 'bob-token' }));
      await settle();

      expect(await tokenCarriedBy(client, assistantService.runTurn)).toBe('ada-token');
      expect(assistantService.runTurn).toHaveBeenCalledWith(
        expect.objectContaining({ requester: expect.objectContaining({ userId: 'u_ada' }) }),
      );
      client.close();
    });

    it('does not authenticate a socket that never did', async () => {
      const assistantService = serverWithAssistant();
      const stranger = await createTestClient(port);

      stranger.send(JSON.stringify({ type: 'auth:refresh', token: 'ada-token' }));
      await settle();
      stranger.send(JSON.stringify({ type: 'assistant:send', text: 'hi' }));

      const [denied] = await collectMessages(stranger, 1);
      expect(denied).toMatchObject({ type: 'error', code: 'NOT_AUTHENTICATED' });
      expect(assistantService.runTurn).not.toHaveBeenCalled();
      stranger.close();
    });
  });

  it('sendToUser reaches every socket of one user and nobody else', async () => {
    makeServer({});
    const a = await connect('ada-token');
    const b = await connect('ada-token');
    const gotA = collectMessages(a, 1);
    const gotB = collectMessages(b, 1);
    const delivered = wsServer.sendToUser('u_ada', { type: 'assistant:status', turnId: 't', status: 'thinking' } as any);
    expect(delivered).toBe(2);
    expect(await gotA).toEqual([{ type: 'assistant:status', turnId: 't', status: 'thinking' }]);
    expect(await gotB).toEqual([{ type: 'assistant:status', turnId: 't', status: 'thinking' }]);
    expect(wsServer.sendToUser('u_nobody', { type: 'assistant:status', turnId: 't', status: 'thinking' } as any)).toBe(0);
    a.close(); b.close();
  });
});
