/**
 * The workspace's job agent (`defaultJobAgentId`) and what it no longer does.
 *
 * A job started with no agent runs the built-in coder — built from the deployed
 * templates, not any row on the Agents list — so `POST /api/jobs` with no agent
 * makes an agent-less job whatever the workspace's agents are (none included).
 * The job agent remains the one agent a widget moderator hands tickets to:
 * `PATCH /server-settings` refuses an id that isn't one of the workspace's
 * agents, and saving it announces the new settings (`server-settings:change`)
 * for the widget mirror to re-push.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import { JobService } from '../../services/JobService.js';
import { AgentEntityService } from '../../services/AgentEntityService.js';
import { ProjectService } from '../../services/TankService.js';
import { WorkflowService } from '../../workflow/service.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

const OWNER = 'u_owner';
const config = { port: 0, host: '127.0.0.1', authMode: 'cloud', serverId: 'srv', serverName: 't', dataDir: '/tmp/runhq-job-agent-test', databasePath: ':memory:', shell: '/bin/sh', flags: { WORKFLOWS_V1: false } } as unknown as Config;
const auth = { mode: 'cloud', authenticate: async (): Promise<AuthResult> => ({ success: true, userId: OWNER, userName: 'owner', isOwner: true }) } as unknown as AuthService;

describe('job agent', () => {
  let app: ReturnType<typeof createHttpServer>;
  let jobService: JobService;
  let agentEntityService: AgentEntityService;
  let serverSettingsService: ServerSettingsService;
  let eventBus: ServerEventBus;
  let projectId: string;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    jobService = new JobService(db);
    agentEntityService = new AgentEntityService(db, new WorkflowService(db));
    serverSettingsService = new ServerSettingsService(db);
    projectId = new ProjectService(db).create({ name: 'P', serverId: config.serverId } as any).id;
    eventBus = new ServerEventBus();
    app = createHttpServer({ canonicalTaskApi: unconfiguredTaskStore(), config, startTime: new Date(), db, auth, channelService, agentService: new AgentService(db, channelService), serverSettingsService, chatChannelService: new ChatChannelService(db), roleService, eventBus, jobService, agentEntityService, projectService: new ProjectService(db) });
  });
  afterEach(() => closeDb());

  const request = (method: string, path: string, body: Record<string, unknown>) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const createJob = (body: Record<string, unknown> = {}) =>
    request('POST', '/api/jobs', { projectId, createBranch: false, command: 'fix the build', ...body });

  it('a job created with no agent runs the built-in coder, not the job agent', async () => {
    agentEntityService.create({ serverId: config.serverId, name: 'Support', template: 'support' });
    const developer = agentEntityService.create({ serverId: config.serverId, name: 'Developer', template: 'claude-code-widget' });
    serverSettingsService.update(config.serverId, { defaultJobAgentId: developer.id });

    const res = await createJob();
    expect(res.status).toBe(201);
    expect((await res.json()).data.agentId).toBeNull();
  });

  it('an explicit agent is still honoured', async () => {
    const developer = agentEntityService.create({ serverId: config.serverId, name: 'Developer' });
    const reviewer = agentEntityService.create({ serverId: config.serverId, name: 'Reviewer' });
    serverSettingsService.update(config.serverId, { defaultJobAgentId: developer.id });

    const res = await createJob({ agentId: reviewer.id });
    expect(res.status).toBe(201);
    expect((await res.json()).data.agentId).toBe(reviewer.id);
  });

  it('starts a job in a workspace with no agents at all', async () => {
    const res = await createJob();
    expect(res.status).toBe(201);
    expect(jobService.listByProject(projectId)).toHaveLength(1);
  });

  it('PATCH /server-settings stores an existing agent, clears on null/empty, refuses an unknown id', async () => {
    const developer = agentEntityService.create({ serverId: config.serverId, name: 'Developer' });

    const set = await request('PATCH', '/api/server-settings', { defaultJobAgentId: developer.id });
    expect(set.status).toBe(200);
    expect((await set.json()).settings.defaultJobAgentId).toBe(developer.id);

    const unknown = await request('PATCH', '/api/server-settings', { defaultJobAgentId: 'ae_nope' });
    expect(unknown.status).toBe(400);
    expect(serverSettingsService.getDefaultJobAgentId(config.serverId)).toBe(developer.id);

    for (const cleared of [null, '']) {
      serverSettingsService.update(config.serverId, { defaultJobAgentId: developer.id });
      const res = await request('PATCH', '/api/server-settings', { defaultJobAgentId: cleared });
      expect(res.status).toBe(200);
      expect((await res.json()).settings.defaultJobAgentId).toBeNull();
    }
  });

  it('a saved job agent is announced, so the widget mirror re-pushes who moderators hand tickets to', async () => {
    const developer = agentEntityService.create({ serverId: config.serverId, name: 'Developer' });
    const seen: Array<string | null> = [];
    eventBus.on('server-settings:change', (settings) => seen.push(settings.defaultJobAgentId));

    await request('PATCH', '/api/server-settings', { defaultJobAgentId: developer.id });
    await request('PATCH', '/api/server-settings', { defaultJobAgentId: 'ae_nope' }); // refused: nothing changed
    await request('PATCH', '/api/server-settings', { defaultJobAgentId: null });
    expect(seen).toEqual([developer.id, null]);
  });
});
