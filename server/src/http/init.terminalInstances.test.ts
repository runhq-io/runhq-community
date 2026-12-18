/**
 * GET /api/init carries every live terminal of the agents the caller can see,
 * in the shape GET /agents/:id/instances returns — so a client can mount a
 * job's terminal on the commit that opens the job, without a round trip for
 * that list first.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { IPty } from 'node-pty';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import { TerminalSessionManager } from '../services/TerminalSessionManager.js';
import { ClaudeCodeSessionManager, type ClaudeChild } from '../services/ClaudeCodeSessionManager.js';
import { EventEmitter } from 'events';
import type { AuthService, AuthResult } from '../auth/index.js';
import type { Config } from '../config.js';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

const OWNER = 'user_owner';

function fakePty(pid: number): IPty {
  return {
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {}, kill() {}, pause() {}, resume() {}, resize() {},
    pid, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

function createTestConfig(): Config {
  return {
    port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv_test', serverName: 'test',
    dataDir: '/tmp/runhq-test', databasePath: ':memory:', shell: '/bin/sh',
    flags: { CLAUDE_CODE_TAB: true },
  } as unknown as Config;
}

/** A `claude` that says nothing — only its existence as an instance matters here. */
class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  stdin = { write: () => true };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() { return true; }
}

function createMockAuth(): AuthService {
  return {
    authenticate: async (token?: string): Promise<AuthResult> => ({
      success: true,
      userId: token ?? OWNER,
      userName: 'owner',
      serverId: 'srv_test',
      isOwner: true,
    }),
  } as unknown as AuthService;
}

describe('GET /api/init → terminalInstances', () => {
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let terminalManager: TerminalSessionManager;
  let claudeCodeManager: ClaudeCodeSessionManager;
  /** Jobs by channel, and the coder terminal each job's workflow declares. */
  let jobsByChannel: Record<string, { id: string }>;
  let coderTerminalByJob: Record<string, { label: string; kind: 'claude' | 'codex' } | null>;

  beforeEach(() => {
    const config = createTestConfig();
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    let pid = 1;
    terminalManager = new TerminalSessionManager({ defaultCwd: process.cwd(), ptySpawn: vi.fn(() => fakePty(pid++)) });
    claudeCodeManager = new ClaudeCodeSessionManager({ defaultCwd: process.cwd(), spawnFn: () => new SilentChild() });
    jobsByChannel = {};
    coderTerminalByJob = {};
    const jobService = {
      listByServer: () => Object.entries(jobsByChannel).map(([channelId, job]) => ({ ...job, channelId, serverId: 'srv_test' })),
      listByChannel: (channelId: string) => (jobsByChannel[channelId] ? [jobsByChannel[channelId]] : []),
    };
    const workflowSubsystem = {
      workflowSvc: {
        getJobWorkflow: (jobId: string) => {
          const coder = coderTerminalByJob[jobId];
          return coder === undefined ? null : { definition: { nodes: coder ? [{ id: 'n1', type: 'live-coder', data: { terminalId: coder.label, kind: coder.kind } }] : [] } };
        },
      },
    };
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService,
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      terminalManager,
      claudeCodeManager,
      jobService: jobService as never,
      workflowSubsystem: workflowSubsystem as never,
    });
  });

  afterEach(() => {
    terminalManager.closeAll();
    closeDb();
  });

  it('lists each visible agent\'s terminals in the per-agent instances shape', async () => {
    const agent = channelService.create({ serverId: 'srv_test', name: 'worker', enabledFeatures: ['agent'] });
    const t1 = terminalManager.createSession(agent.id, { label: 'terminal_1' });
    const t2 = terminalManager.createSession(agent.id, { label: 'server' });
    terminalManager.createSession('agent_nobody_can_see', { label: 'hidden' });

    const res = await app.request('/api/init', { headers: { Authorization: `Bearer ${OWNER}` } });
    expect(res.status).toBe(200);
    const { terminalInstances } = (await res.json()).data;

    expect(terminalInstances.map((i: any) => i.instanceId).sort()).toEqual([t1, t2].sort());
    const first = terminalInstances.find((i: any) => i.instanceId === t1);
    expect(first).toMatchObject({ agentId: agent.id, modalityType: 'terminal', label: 'terminal_1' });
    expect(first.state).toMatchObject({ isRunning: expect.any(Boolean) });

    // Same fields as the per-agent route, so the client can treat both alike.
    const perAgent = await app.request(`/api/agents/${agent.id}/instances`, { headers: { Authorization: `Bearer ${OWNER}` } });
    const { instances } = await perAgent.json();
    const { agentId: _agentId, ...fromInit } = first;
    expect(instances.find((i: any) => i.instanceId === t1)).toEqual(fromInit);
  });

  it("carries the agents' chat instances and each job channel's coder terminal — the pane's chat needs both on its first commit", async () => {
    // A job whose coder runs in chat: its channel has the terminal the workflow
    // names AND a claude-code instance bound to that terminal. The pane mounts
    // the chat only once it knows both; learning them from the per-agent
    // fetch put the `claude:connect` one round trip after the click.
    const agent = channelService.create({ serverId: 'srv_test', name: 'coder', enabledFeatures: ['agent'] });
    const terminalId = terminalManager.createSession(agent.id, { label: 'terminal_1' });
    const chatId = claudeCodeManager.createSession(agent.id, { callSource: 'chat', terminalId });
    jobsByChannel[agent.id] = { id: 'job_1' };
    coderTerminalByJob['job_1'] = { label: 'terminal_1', kind: 'claude' };
    // A job whose workflow has no coder, and a channel with no job at all.
    const plain = channelService.create({ serverId: 'srv_test', name: 'plain', enabledFeatures: ['agent'] });
    jobsByChannel[plain.id] = { id: 'job_2' };
    coderTerminalByJob['job_2'] = null;

    const res = await app.request('/api/init?shape=lean', { headers: { Authorization: `Bearer ${OWNER}` } });
    const { terminalInstances, coderTerminals } = (await res.json()).data;

    const chat = terminalInstances.find((i: any) => i.instanceId === chatId);
    expect(chat).toMatchObject({ agentId: agent.id, modalityType: 'claude-code', label: 'Claude Code', state: { terminalId, kind: 'process' } });
    // Same fields as the per-agent route, so the client can treat both alike.
    const perAgent = await app.request(`/api/agents/${agent.id}/instances`, { headers: { Authorization: `Bearer ${OWNER}` } });
    const body = await perAgent.json();
    const { agentId: _agentId, ...fromInit } = chat;
    expect(body.instances.find((i: any) => i.instanceId === chatId)).toEqual(fromInit);
    expect(body.coderTerminal).toEqual({ label: 'terminal_1', kind: 'claude' });

    expect(coderTerminals).toEqual({ [agent.id]: { label: 'terminal_1', kind: 'claude' } });
  });

  it('is empty, not absent, when there are no terminals', async () => {
    const res = await app.request('/api/init', { headers: { Authorization: `Bearer ${OWNER}` } });
    const { terminalInstances, coderTerminals } = (await res.json()).data;
    expect(terminalInstances).toEqual([]);
    expect(coderTerminals).toEqual({});
  });
});
