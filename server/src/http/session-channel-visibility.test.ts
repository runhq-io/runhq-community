/**
 * BUG REPRODUCTION: Session backing channels return 404 / are unavailable
 *
 * User report: Clicking any session shows "Session channel is unavailable -
 * The backing channel for this session could not be found" with a 404 error on
 * GET /api/channels/agent_ExampleAgent0001
 *
 * Root cause investigation:
 * 1. Sessions auto-create a backing channel via ChannelService.createFromAgentInput()
 * 2. createFromAgentInput() sets isPrivate: true on the backing channel
 * 3. On authenticated servers, GET /api/init calls filterVisibleUnifiedChannels()
 *    which excludes isPrivate channels unless the user has view_channel permission
 * 4. No view_channel permission override is created for the session backing channel
 * 5. Result: non-owner users don't receive the backing channel in their init payload
 * 6. The client's SessionView falls back to GET /api/channels/:id, which works
 *    IF the channel exists, but returns 404 if the DB was cleared on redeploy
 *
 * This test reproduces the systemic bug: session backing channels created with
 * isPrivate: true are invisible to non-owner users via the init endpoint.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import { JobService } from '../services/JobService.js';
import { AgentEntityService } from '../services/AgentEntityService.js';
import { ProjectService } from '../services/TankService.js';
import { WorkflowService } from '../workflow/service.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import type { Config } from '../config.js';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

// =============================================================================
// Test Helpers
// =============================================================================

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test123',
    serverName: 'Test Server',
    authMode: 'cloud',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
    ...overrides,
  };
}

/**
 * Mock auth: token format "user_{userId}_{role}"
 * isOwner: true only when role is 'owner'
 */
function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (!token) return { success: false, error: 'Token required' };
      const parts = token.split('_');
      if (parts.length < 3 || parts[0] !== 'user') {
        return { success: false, error: 'Invalid token format' };
      }
      const userId = parts[1];
      const cloudRole = parts.slice(2).join('_');
      return {
        success: true,
        userId,
        userName: userId,
        userEmail: `${userId}@test.com`,
        isOwner: cloudRole === 'owner',
      };
    },
  };
}

function authHeader(token: string) {
  return { Authorization: `Bearer ${token}` };
}
function jsonHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

const OWNER = 'user_alice_owner';
const MEMBER = 'user_charlie_member';

async function createJobWithBackingChannel(
  app: ReturnType<typeof createHttpServer>,
  projectId: string,
  agentId: string,
  command = 'fix bug',
) {
  const res = await app.request('/api/jobs', {
    method: 'POST',
    headers: jsonHeaders(OWNER),
    body: JSON.stringify({
      agentId,
      projectId,
      command,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()).data;
}

// =============================================================================
// Tests
// =============================================================================

describe('Session backing channel visibility', () => {
  let config: Config;
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let jobService: JobService;
  let agentEntityService: AgentEntityService;
  let projectService: ProjectService;
  let roleService: RoleService;

  beforeEach(() => {
    config = createTestConfig({ authMode: 'cloud' });
    initDb({ path: ':memory:' });

    const db = getDb();
    channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    jobService = new JobService(db);
    agentEntityService = new AgentEntityService(db, new WorkflowService(db));
    projectService = new ProjectService(db);

    const eventBus = new ServerEventBus();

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
      eventBus,
      jobService,
      agentEntityService,
      projectService,
    });
  });

  afterEach(() => {
    closeDb();
  });

  it('job backing channels are included in init for non-owner users', async () => {
    // Step 1: Create a tank
    const tank = projectService.create({ name: 'Test Tank', serverId: config.serverId });

    // Step 2: Create an agent entity
    const agentEntity = agentEntityService.create({
      serverId: config.serverId,
      name: 'test-coder',
    });

    // Step 3: Create a job (which auto-creates a backing channel)
    const jobData = await createJobWithBackingChannel(app, tank.id, agentEntity.id);
    const jobChannelId = jobData.channelId;

    // Verify the backing channel exists and is public (fix: no longer private)
    expect(jobChannelId).toBeTruthy();
    const backingChannel = channelService.get(jobChannelId);
    expect(backingChannel).not.toBeNull();
    expect(backingChannel!.isPrivate).toBe(false);

    // Step 4: Owner should see the channel in init (owner bypasses isPrivate filter)
    const ownerInit = await app.request('/api/init', { headers: authHeader(OWNER) });
    expect(ownerInit.status).toBe(200);
    const ownerData = (await ownerInit.json()).data;
    const ownerChannelIds = ownerData.unifiedChannels.map((ch: any) => ch.id);
    expect(ownerChannelIds).toContain(jobChannelId);

    // Step 5: Non-owner member should ALSO see the session backing channel in init
    // BUG: This fails because filterVisibleUnifiedChannels excludes isPrivate channels
    // that don't have a view_channel permission override. Session backing channels
    // never get permission overrides, so non-owner users can't see them.
    const memberInit = await app.request('/api/init', { headers: authHeader(MEMBER) });
    expect(memberInit.status).toBe(200);
    const memberData = (await memberInit.json()).data;
    const memberChannelIds = memberData.unifiedChannels.map((ch: any) => ch.id);

    // This SHOULD pass but FAILS due to the bug:
    // The session backing channel is private and the member has no override
    expect(memberChannelIds).toContain(jobChannelId);
  });

  it('non-owner user sees jobs and their backing channels in init', async () => {
    // This reproduces the exact user experience: the client receives jobs in init
    // but the corresponding channels are filtered out.
    const tank = projectService.create({ name: 'My Tank', serverId: config.serverId });
    const agentEntity = agentEntityService.create({
      serverId: config.serverId,
      name: 'worker-bot',
    });

    // Create job as owner (simulates job creation in production)
    const job = await createJobWithBackingChannel(app, tank.id, agentEntity.id, 'fix issue');

    // Non-owner user fetches init
    const memberInit = await app.request('/api/init', { headers: authHeader(MEMBER) });
    const memberData = (await memberInit.json()).data;

    // Jobs are included in init.
    const memberJobIds = memberData.jobs.map((j: any) => j.id);
    expect(memberJobIds).toContain(job.id);

    // But the backing channel is NOT included (filtered out by isPrivate)
    const memberChannelIds = memberData.unifiedChannels.map((ch: any) => ch.id);

    // The job references a channelId that the client must also have in its channel store.
    const jobFromInit = memberData.jobs.find((j: any) => j.id === job.id);
    expect(jobFromInit.channelId).toBeTruthy();

    // BUG: The backing channel should be in the unified channels list
    // but it's filtered out because isPrivate=true and no view_channel override exists
    expect(memberChannelIds).toContain(jobFromInit.channelId);
  });

  it('GET /api/channels/:id returns 404 when channel does not exist (user symptom)', async () => {
    // This reproduces the exact 404 the user sees in their console.
    // The client's SessionView falls back to fetching the channel directly,
    // but if the channel was deleted or never existed, it gets a 404.
    const nonExistentId = 'agent_ExampleAgent0001';

    const res = await app.request(`/api/channels/${nonExistentId}`, {
      headers: authHeader(OWNER),
    });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe('Channel not found');
  });

  it('job backing channels should not be created with isPrivate=true', async () => {
    // The root cause: createFromAgentInput() hardcodes isPrivate: true
    // For session backing channels, this should be false (or they should have
    // permission overrides added for all server members)
    const tank = projectService.create({ name: 'Test Tank', serverId: config.serverId });
    const agentEntity = agentEntityService.create({
      serverId: config.serverId,
      name: 'agent-x',
    });

    const job = await createJobWithBackingChannel(app, tank.id, agentEntity.id);

    const channel = channelService.get(job.channelId);
    expect(channel).not.toBeNull();

    // BUG: isPrivate is true, but session backing channels need to be accessible
    // to all users who can see the session. This assertion documents the expected fix.
    expect(channel!.isPrivate).toBe(false);
  });
});
