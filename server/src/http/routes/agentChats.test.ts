/**
 * POST /api/chat/agent-chats — the room an "Agent Chat" becomes on its first
 * message: a project's, or the server's own (no projectId). Any member who
 * may send messages can start one (no `manage_channel`); the room is a
 * public chat room with the `assistant` feature.
 *
 * Naming is two steps — the SEED the room is created with (the message's
 * first words, numbered within its scope when the message gives none), then
 * the rename to what the namer calls the conversation. The second step is
 * the `names a chat after what it is about` block at the end.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { RoleService } from '../../services/RoleService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import type { AgentEntity } from '@runhq/server-protocol';
import { AgentOptions } from '../../assistant/AgentOptions.js';
import type { AssistantEngine } from '../../assistant/engines/AssistantEngine.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';
import { RecordingModel, modelRouterOver } from '../../services/modelProvider/testing.js';
import { ModelCallError } from '../../services/modelProvider/ModelProvider.js';

const OWNER = 'alice';
const MEMBER = 'charlie';

function createTestConfig(): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: 'ws_test123', serverName: 'Test Server', authMode: 'cloud',
    staticToken: null, cloudApiUrl: null, serverToken: null, serverSessionPublicKey: null, databasePath: ':memory:',
    dataDir: './data', apiUrl: null, anthropicApiKey: null, publicUrl: null, previewDomain: null, clientUrl: null,
    previewWidgetJsUrl: null, version: '0.1.0', flags: { WORKFLOWS_V1: false }, workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  } as Config;
}

/** Tokens are user ids; the owner is Alice. */
function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (token !== OWNER && token !== MEMBER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: token, userName: token, userEmail: `${token}@test.com`, isOwner: token === OWNER };
    },
  };
}

const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

/** The server's agents as the picker sees them: an API agent (the default), one Claude Code, one Codex. */
function createAgentOptions(): AgentOptions {
  const engine = (kind: AssistantEngine['kind']): AssistantEngine => ({ kind, run: async () => ({ reply: '' }) });
  const agent = (id: string, name: string, starterTemplate: AgentEntity['starterTemplate'], sortOrder: number): AgentEntity =>
    ({ id, serverId: 'ws_test123', name, enabledTools: [], runtime: 'peonbot', autoStartTasks: false, undeletable: false, sortOrder, starterTemplate, createdAt: 1, updatedAt: 1 } as AgentEntity);
  return new AgentOptions({
    agents: () => [agent('ae_suha', 'Suha', 'general', 0), agent('ae_claude', 'Claude Code', 'claude-code', 1), agent('ae_codex', 'Codex', 'codex', 2)],
    loggedIn: (kind) => kind === 'claude',
    api: () => engine('api'),
    coder: (kind) => engine(kind),
  });
}

describe('POST /api/chat/agent-chats', () => {
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let eventBus: ServerEventBus;
  let config: Config;
  let serverId: string;
  /** Whether the server's model answers: off (no AI, as on a server nobody signed in on) until `namer()` turns it on. */
  let hostedAi: boolean;
  /** What the model answers each call: a name, or the failure it throws. */
  let answer: string | Error;
  /** The edition's provider, recording what the namer asks. */
  let model: RecordingModel;

  beforeEach(() => {
    config = createTestConfig();
    hostedAi = false;
    answer = new ModelCallError('no answer scripted', 'failed', null);
    model = new RecordingModel(() => answer);
    eventBus = new ServerEventBus();
    serverId = config.serverId;
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(serverId);
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus,
      agentOptions: createAgentOptions(),
      // The server's model as production wires it, on the edition's provider
      // once `namer()` says the plan has it; before that no coder is signed
      // in either, so nothing answers and nothing is asked.
      serverModel: modelRouterOver(model, { hostedAi: () => hostedAi }),
    });
  });

  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
  });


  /** The labeling model, answering every call with `name`. Returns the model, which records each call. */
  const namer = (name: string) => {
    hostedAi = true;
    answer = name;
    return model;
  };

  const start = (token: string, message: unknown, projectId: string | null = 'p1') =>
    app.request('/api/chat/agent-chats', { method: 'POST', headers: headers(token), body: JSON.stringify({ projectId, message }) });

  it('lets a plain member (send_messages, no manage_channel) start one: a public agent-chat room seeded from the message', async () => {
    const denied = await app.request('/api/chat/channels', { method: 'POST', headers: headers(MEMBER), body: JSON.stringify({ name: 'x' }) });
    expect(denied.status).toBe(403);

    const res = await start(MEMBER, 'How do I add users to this project?');
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ name: 'how-do-i-add-users-to-this', projectId: 'p1', type: 'chat', isPrivate: false, createdBy: MEMBER });
    expect(data.enabledFeatures).toEqual(['chat', 'assistant']);
    expect(channelService.get(data.id)?.enabledFeatures).toEqual(['chat', 'assistant']);
  });

  it('numbers a chat whose message gives no usable name, per scope', async () => {
    expect((await (await start(OWNER, '배포 상태 알려줘')).json()).data.name).toBe('chat');
    expect((await (await start(OWNER, '???')).json()).data.name).toBe('chat-2');
    expect((await (await start(OWNER, '!!!', 'p2')).json()).data.name).toBe('chat');
    expect((await (await start(OWNER, '!!!', null)).json()).data.name).toBe('chat');
  });

  it("starts the SERVER's own chat with no project", async () => {
    const res = await start(MEMBER, 'Create a new project for the docs site', null);
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ name: 'create-a-new-project-for-the', projectId: null });
    expect(data.enabledFeatures).toEqual(['chat', 'assistant']);
  });

  it('lets the starter, or a channel manager, move a chat between projects and server-wide; nobody else', async () => {
    const { data: chat } = await (await start(MEMBER, 'Deploy staging', 'p1')).json();
    const move = (token: string, projectId: unknown) =>
      app.request(`/api/chat/agent-chats/${chat.id}`, { method: 'PATCH', headers: headers(token), body: JSON.stringify({ projectId }) });
    // The starter (a plain member) moves their own chat.
    expect((await move(MEMBER, null)).status).toBe(200);
    expect(channelService.get(chat.id)?.projectId).toBeNull();
    expect((await move(MEMBER, 'p2')).status).toBe(200);
    expect(channelService.get(chat.id)?.projectId).toBe('p2');
    // The owner (manage_channel) moves anyone's.
    expect((await move(OWNER, 'p1')).status).toBe(200);
    // A missing projectId is a bad request; an ordinary room is not an agent chat.
    expect((await app.request(`/api/chat/agent-chats/${chat.id}`, { method: 'PATCH', headers: headers(MEMBER), body: '{}' })).status).toBe(400);
    const general = channelService.create({ name: 'general', serverId, enabledFeatures: ['chat'] });
    expect((await app.request(`/api/chat/agent-chats/${general.id}`, { method: 'PATCH', headers: headers(OWNER), body: JSON.stringify({ projectId: null }) })).status).toBe(404);
  });

  it('stores the chosen agent, rejects one that is not one of the server\'s agents, and stores "no choice" as null', async () => {
    const startWith = (assistantAgentId: unknown) =>
      app.request('/api/chat/agent-chats', { method: 'POST', headers: headers(MEMBER), body: JSON.stringify({ projectId: 'p1', message: 'Plan the release', assistantAgentId }) });

    const chosen = await startWith('ae_codex');
    expect(chosen.status).toBe(201);
    const { data } = await chosen.json();
    expect(data.assistantAgentId).toBe('ae_codex');
    expect(channelService.get(data.id)?.assistantAgentId).toBe('ae_codex');

    // No choice is stored as null: the default agent is resolved per turn,
    // never pinned. An API agent is as selectable as a coder.
    expect((await (await startWith(null)).json()).data.assistantAgentId).toBeNull();
    expect((await (await start(MEMBER, 'No agent field at all')).json()).data.assistantAgentId).toBeNull();
    expect((await (await startWith('ae_suha')).json()).data.assistantAgentId).toBe('ae_suha');
    // There is no built-in: a made-up id for one is as unknown as any other.
    expect((await startWith('assistant')).status).toBe(400);

    const bogus = await startWith('bogus');
    expect(bogus.status).toBe(400);
    expect((await bogus.json()).error).toBe('Unknown agent');
    expect((await startWith(42)).status).toBe(400);
  });

  it('PATCH changes the agent a chat runs on — alone or with the project; at least one field is required', async () => {
    const { data: chat } = await (await start(MEMBER, 'Deploy staging', 'p1')).json();
    const patch = (token: string, body: Record<string, unknown>) =>
      app.request(`/api/chat/agent-chats/${chat.id}`, { method: 'PATCH', headers: headers(token), body: JSON.stringify(body) });

    expect((await patch(MEMBER, { assistantAgentId: 'ae_claude' })).status).toBe(200);
    expect(channelService.get(chat.id)?.assistantAgentId).toBe('ae_claude');
    expect(channelService.get(chat.id)?.projectId).toBe('p1'); // untouched

    // Both fields in one request.
    const both = await patch(MEMBER, { projectId: 'p2', assistantAgentId: 'ae_codex' });
    expect(both.status).toBe(200);
    expect((await both.json()).data).toMatchObject({ projectId: 'p2', assistantAgentId: 'ae_codex' });

    // Clearing goes back to the default agent.
    expect((await patch(MEMBER, { assistantAgentId: null })).status).toBe(200);
    expect(channelService.get(chat.id)?.assistantAgentId).toBeNull();

    const bogus = await patch(MEMBER, { assistantAgentId: 'bogus' });
    expect(bogus.status).toBe(400);
    expect((await bogus.json()).error).toBe('Unknown agent');
    expect(channelService.get(chat.id)?.assistantAgentId).toBeNull();

    // Neither field: nothing to do.
    expect((await patch(MEMBER, { name: 'x' })).status).toBe(400);
    // A stranger without manage_channel may not change the agent either.
    const { data: theirs } = await (await start(OWNER, 'Owner chat', 'p1')).json();
    expect((await app.request(`/api/chat/agent-chats/${theirs.id}`, { method: 'PATCH', headers: headers(MEMBER), body: JSON.stringify({ assistantAgentId: 'ae_claude' }) })).status).toBe(403);
  });

  it('requires a first message and a caller', async () => {
    expect((await start(OWNER, '   ')).status).toBe(400);
    expect((await start(OWNER, 42)).status).toBe(400);
    const anon = await app.request('/api/chat/agent-chats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: 'p1', message: 'hi' }) });
    expect(anon.status).toBe(401);
  });
  describe('names a chat after what it is about', () => {
    /**
     * A message whose first words are a question form, not a subject: the
     * seed they make ("so-why-are-we-still-not-seeing") is what everyone on
     * the server would read in the sidebar forever.
     */
    const FOLLOW_UP = 'so why are we still not seeing any user activity logged? i thought you said you implemented the runhq sdk??';

    it('creates the room on the seed, then renames it to what the namer answered and pushes the rename', async () => {
      const labeler = namer('missing-sdk-activity-logging');
      const updated: string[] = [];
      eventBus.on('channel:change', (channel, action) => { if (action === 'updated') updated.push(channel.name); });

      const { data } = await (await start(MEMBER, FOLLOW_UP)).json();
      // The response is the room as it exists NOW: the seed, so the client
      // has a room to show without waiting on a model.
      expect(data.name).toBe('so-why-are-we-still-not-seeing');

      await vi.waitFor(() => expect(channelService.get(data.id)?.name).toBe('missing-sdk-activity-logging'));
      expect(updated).toEqual(['missing-sdk-activity-logging']);
      expect(labeler.calls).toHaveLength(1);
      expect(labeler.textCalls()[0]!.user).toContain('user activity logged');
    });

    it('names a message no channel name can hold, instead of leaving it numbered', async () => {
      namer('deploy-status');
      const { data } = await (await start(OWNER, '배포 상태 알려줘')).json();
      expect(data.name).toBe('chat');
      await vi.waitFor(() => expect(channelService.get(data.id)?.name).toBe('deploy-status'));
    });

    it('asks no model when the message fits a channel name whole — it is already its own name', async () => {
      const labeler = namer('deploy-staging-now');
      const { data } = await (await start(MEMBER, 'Deploy staging now')).json();
      expect(data.name).toBe('deploy-staging-now');
      expect(labeler.calls).toHaveLength(0);
    });

    it('numbers a name another chat in the same scope already wears', async () => {
      namer('release-planning');
      const { data: first } = await (await start(MEMBER, 'What is left before we can ship the release?')).json();
      await vi.waitFor(() => expect(channelService.get(first.id)?.name).toBe('release-planning'));
      const { data: second } = await (await start(OWNER, 'Can you walk me through the release plan again please?')).json();
      await vi.waitFor(() => expect(channelService.get(second.id)?.name).toBe('release-planning-2'));
      // Another scope is another sidebar: the plain name is free there.
      const { data: elsewhere } = await (await start(OWNER, 'Can you walk me through the release plan again please?', 'p2')).json();
      await vi.waitFor(() => expect(channelService.get(elsewhere.id)?.name).toBe('release-planning'));
    });

    it('keeps a name a person chose while the namer was out', async () => {
      namer('missing-sdk-activity-logging');
      const { data } = await (await start(MEMBER, FOLLOW_UP)).json();
      channelService.update(data.id, { name: 'sdk-thread' });
      // Nothing to wait for — the rename must never land — so let the
      // namer's promise settle and assert the hand-picked name survived it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(channelService.get(data.id)?.name).toBe('sdk-thread');
    });

    it('keeps the seed when no model answers', async () => {
      hostedAi = true;
      answer = new ModelCallError('network down', 'network', 'runhq-hosted');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { data } = await (await start(MEMBER, FOLLOW_UP)).json();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(channelService.get(data.id)?.name).toBe('so-why-are-we-still-not-seeing');
    });
  });
});
