/**
 * Live LLM tests for a chat turn — the REAL loop (`AssistantService`)
 * driving the REAL model, with faked workspace reads and auto-answered client
 * tools. See `src/agent/LIVE_TESTS.md` for the family's rules; in short:
 * assert on STRUCTURE (which tool ran, with which ids), never on prose, and
 * skip silently without `ANTHROPIC_API_KEY`.
 *
 * What these prove that the unit tests cannot: the tool schemas are
 * accepted by the API, the product map + rules actually make the model open
 * the right page or create the right thing, and a room command is answered
 * from the transcript.
 */
import { buildModules } from './modules/index.js';
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import type Anthropic from '@anthropic-ai/sdk';
import type { AssistantServerMessage, ChatChannelMessage } from '@runhq/server-protocol';
import type { ClaudeResponse, ContentBlock } from '@runhq/server-runtime';
import * as schema from '../db/schema.js';
import { getAnthropicClient, HAS_ANTHROPIC_KEY, LIVE_TEST_MODEL, LIVE_TEST_TIMEOUT_MS } from '../agent/live-test-helpers.js';
import { AssistantService, MAX_TOOL_ROUNDS, type AssistantModelClient } from './AssistantService.js';
import { ApiEngine } from './engines/ApiEngine.js';
import { AssistantStore } from './AssistantStore.js';
import { TurnTraceStore } from './TurnTraceStore.js';
import { AssistantToolRegistry } from './AssistantToolRegistry.js';
import { ClientToolBridge } from './ClientToolBridge.js';

/** The service's model client over the SDK, so the loop under test is the production one. */
function sdkModel(): AssistantModelClient {
  const client = getAnthropicClient();
  return {
    async callWithTools(params): Promise<ClaudeResponse> {
      const resp = await client.messages.create({
        model: params.model ?? LIVE_TEST_MODEL,
        max_tokens: params.maxTokens ?? 1500,
        temperature: 0,
        system: params.system,
        tools: params.tools as Anthropic.Tool[],
        messages: params.messages as Anthropic.MessageParam[],
      });
      return {
        content: resp.content as unknown as ContentBlock[],
        stop_reason: resp.stop_reason as ClaudeResponse['stop_reason'],
        usage: { input_tokens: resp.usage.input_tokens, output_tokens: resp.usage.output_tokens },
      };
    },
  };
}

interface Live {
  service: AssistantService;
  clientCalls: Array<{ name: string; input: Record<string, unknown> }>;
  posted: Array<{ content: string; actions: unknown[] }>;
  roomMessages: ChatChannelMessage[];
}

function makeLive(): Live {
  const sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE assistant_messages (id TEXT PRIMARY KEY, server_id TEXT NOT NULL, user_id TEXT NOT NULL,
    role TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE assistant_turns (turn_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE assistant_turn_events (turn_id TEXT NOT NULL, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (turn_id, seq));`);
  const db = drizzle(sqlite, { schema });
  const clientCalls: Live['clientCalls'] = [];
  const posted: Live['posted'] = [];
  const roomMessages: ChatChannelMessage[] = [];

  const tools = new AssistantToolRegistry({
    serverName: () => 'Acme dev box',
    listProjects: () => [
      { id: 'p_webapp', serverId: 's', name: 'Webapp', baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'webapp' }, deployConfig: { environments: [{ id: 'env_staging', name: 'staging', branch: 'main' }] } } as any,
      { id: 'p_widget', serverId: 's', name: 'Widget', baseBranch: null, github: null } as any,
    ],
    getProject: (id) => (id === 'p_webapp' ? ({ id, name: 'Webapp' } as any) : id === 'p_widget' ? ({ id, name: 'Widget' } as any) : null),
    listTasks: async () => [{ id: 't_1', title: 'Fix login redirect loop', status: 'pending', projectId: 'p_webapp', channelId: 'todo_webapp', createdAt: 1 } as any],
    listJobs: () => [],
    getChannel: (id) => (id === 'room_general' ? ({ id, name: 'general', projectId: 'p_webapp' } as any) : null),
    roomMessages: () => roomMessages,
    memberName: () => undefined,
    hasServerPermission: () => true,
    hasChannelPermission: () => true,
  }, {
    serverId: 's',
    modules: buildModules({}),
  });

  const bridge = new ClientToolBridge({
    sendToClient: (_clientId, message: AssistantServerMessage) => {
      if (message.type !== 'assistant:tool_call') return true;
      clientCalls.push({ name: message.name, input: message.input });
      const results: Record<string, unknown> = {
        navigate: { summary: 'Opened the page', path: '/server/s/…' },
        create_task: { summary: `Created task "${String(message.input.title)}"`, taskId: 't_new', title: message.input.title, projectId: message.input.projectId, projectName: 'Webapp' },
        create_job: { summary: 'Started job "New job"', jobId: 'j_new', name: 'New job' },
        deploy_project: { summary: 'Deploying to staging', recordId: 'd_1', environmentName: 'staging', outcome: 'running' },
        open_invite_member: { summary: 'Opened Invite member' },
        open_new_project: { summary: 'Opened New project' },
      };
      setTimeout(() => bridge.resolve(message.turnId, message.toolUseId, { ok: true, result: results[message.name] ?? {} }), 5);
      return true;
    },
  });

  const service = new AssistantService({
    serverId: 's',
    serverName: () => 'Acme dev box',
    engineFor: async () => ({
      engine: new ApiEngine({ model: sdkModel(), modelId: LIVE_TEST_MODEL, maxRounds: MAX_TOOL_ROUNDS }),
      agent: { id: 'ag1', name: 'Suha', character: 'woman', systemPrompt: null, model: null, starterTemplate: 'general' },
      note: null,
      cwd: null,
    }),
    tools,
    moduleDescriptions: () => '- none registered on this server',
    bridge,
    store: new AssistantStore(db, 's'),
    traces: new TurnTraceStore(db),
    room: {
      get: (id) => (id === 'room_general' ? { id, name: 'general', projectId: 'p_webapp', assistantSessionId: null } : null),
      recentMessages: () => roomMessages,
      memberName: () => undefined,
      post: (_channelId, _agent, content, metadata) => posted.push({ content, actions: (metadata as { assistant: { actions: unknown[] } }).assistant.actions }),
      typing: () => {},
      trace: () => {},
      traceEnd: () => {},
      rememberSession: () => {},
      resolveUpload: () => null,
    },
    isAdmin: () => true,
    sendToUser: (_userId, message) => {
      if (message.type === 'assistant:status') console.log(`  status: ${message.status}${message.label ? ` — ${message.label}` : ''}`);
    },
  });
  return { service, clientCalls, posted, roomMessages };
}

const requester = { clientId: 'c', userId: 'u_me', userName: 'Me', isOwner: true, authToken: null };
const context = { projectId: 'p_webapp', tab: 'jobs', pathname: '/server/s/project/p_webapp/jobs' };

describe.skipIf(!HAS_ANTHROPIC_KEY)('AssistantService (live)', () => {
  it('"how do I add users?" opens the invite dialog or Server settings › Team', async () => {
    const live = makeLive();
    const result = await live.service.runTurn({ requester, source: { kind: 'direct', context }, text: 'how do I add users to this server?' });
    console.log(result.reply, JSON.stringify(live.clientCalls));
    expect(result.status).toBe('done');
    const opened = live.clientCalls.some((c) =>
      c.name === 'open_invite_member'
      || (c.name === 'navigate' && (c.input.target as { kind: string; section?: string }).kind === 'server_settings'
        && (c.input.target as { section?: string }).section === 'team'));
    expect(opened).toBe(true);
    expect(result.actions.every((a) => a.ok)).toBe(true);
  }, LIVE_TEST_TIMEOUT_MS * 2);

  it('"create a task for …" creates it in the project on screen and reports the title', async () => {
    const live = makeLive();
    const result = await live.service.runTurn({ requester, source: { kind: 'direct', context }, text: 'create a task: the settings page crashes on an empty avatar URL' });
    console.log(result.reply, JSON.stringify(live.clientCalls));
    expect(result.status).toBe('done');
    const created = live.clientCalls.find((c) => c.name === 'create_task');
    expect(created).toBeTruthy();
    expect(created!.input.projectId).toBe('p_webapp');
    expect(String(created!.input.title).toLowerCase()).toMatch(/avatar|settings|crash/);
    expect(result.actions.some((a) => a.tool === 'create_task' && a.ok)).toBe(true);
  }, LIVE_TEST_TIMEOUT_MS * 2);

  it('a bare /agent in a room assesses the discussion and proposes or takes the next step', async () => {
    const live = makeLive();
    live.roomMessages.push(
      { id: 'm1', channelId: 'room_general', userId: 'u_bob', userName: 'Bob', content: 'The login page loops back to itself after Google sign-in on staging.', createdAt: new Date().toISOString() },
      { id: 'm2', channelId: 'room_general', userId: 'u_ada', userName: 'Ada', content: 'The callback URL is wrong — someone should fix it this week.', createdAt: new Date().toISOString() },
      { id: 'm3', channelId: 'room_general', userId: 'u_me', userName: 'Me', content: '/agent', createdAt: new Date().toISOString() },
    );
    const result = await live.service.runTurn({ requester, source: { kind: 'room', channelId: 'room_general' }, text: '' });
    console.log(result.reply, JSON.stringify(live.clientCalls));
    expect(result.status).toBe('done');
    expect(live.posted).toHaveLength(1);
    expect(live.posted[0].content.toLowerCase()).toMatch(/login|callback|sign-in|staging/);
  }, LIVE_TEST_TIMEOUT_MS * 2);
});
