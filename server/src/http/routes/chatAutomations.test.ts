/**
 * `/chat/channels/:id/automations` and `/chat/automations/:id`.
 *
 * The routes carry no rules of their own — they carry the CHAT's rules
 * (`view_channel` to read, `send_messages` to arm, creator-or-`manage_channel`
 * to change), and they hand a `ChatAutomationError` back with its own status.
 * This file is about those two things.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { RoleService } from '../../services/RoleService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ChatAutomationService } from '../../services/ChatAutomationService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

const OWNER = 'alice';
const MEMBER = 'bob';
const OTHER = 'dave';
const SERVER_ID = 'ws_test123';
const NOW = Date.UTC(2026, 0, 1, 3, 0, 0);
const HOUR = 3_600_000;

function createTestConfig(): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: SERVER_ID, serverName: 'Test Server', authMode: 'cloud',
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
      if (token !== OWNER && token !== MEMBER && token !== OTHER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: token, userName: token, userEmail: `${token}@test.com`, isOwner: token === OWNER };
    },
  };
}

const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

describe('chat automation routes', () => {
  let app: ReturnType<typeof createHttpServer>;
  let automations: ChatAutomationService;
  let roleService: RoleService;
  let channelId: string;

  beforeEach(() => {
    const config = createTestConfig();
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const chatChannelService = new ChatChannelService(db);
    roleService = new RoleService(db);
    roleService.ensureDefaultRoles(SERVER_ID);
    channelId = chatChannelService.createChannel(SERVER_ID, 'agent-chat').id;
    automations = new ChatAutomationService(db, SERVER_ID, { now: () => NOW });
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService,
      roleService,
      eventBus: new ServerEventBus(),
      chatAutomationService: automations,
    });
  });

  afterEach(() => closeDb());

  const list = (token: string) => app.request(`/api/chat/channels/${channelId}/automations`, { headers: headers(token) });
  const arm = (token: string, body: unknown) =>
    app.request(`/api/chat/channels/${channelId}/automations`, { method: 'POST', headers: headers(token), body: JSON.stringify(body) });
  const patch = (token: string, id: string, body: unknown) =>
    app.request(`/api/chat/automations/${id}`, { method: 'PATCH', headers: headers(token), body: JSON.stringify(body) });
  const remove = (token: string, id: string) =>
    app.request(`/api/chat/automations/${id}`, { method: 'DELETE', headers: headers(token) });

  const TRIGGER = {
    kind: 'trigger',
    instruction: 'Merge it, then deploy to staging.',
    trigger: { event: 'job.finished', scope: { jobId: 'job_a' } },
  };

  /** Take `view_channel` away from everyone on this chat. */
  const hideChannel = () => {
    const everyone = roleService.getEveryoneRole(SERVER_ID)!;
    roleService.setChannelOverride(channelId, { roleId: everyone.id, deny: { view_channel: true, send_messages: true } });
  };

  // =========================================================================
  // Arming
  // =========================================================================

  it('lets a plain member arm one (send_messages), and stores it against the chat in the path', async () => {
    const res = await arm(MEMBER, { ...TRIGGER, channelId: 'ch_somewhere_else' });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    expect(data).toMatchObject({ channelId, kind: 'trigger', enabled: true, createdBy: MEMBER, createdByName: MEMBER });
    expect(data.trigger).toEqual({ event: 'job.finished', scope: { jobId: 'job_a' }, match: {}, once: true });
    expect(automations.list(channelId)).toHaveLength(1);
  });

  it('arms a schedule', async () => {
    const res = await arm(OWNER, { kind: 'schedule', instruction: 'Post the digest.', schedule: { cron: '0 9 * * 1-5', timezone: 'UTC' } });
    expect(res.status).toBe(201);
    expect((await res.json()).data.schedule).toEqual({ cron: '0 9 * * 1-5', timezone: 'UTC' });
  });

  it('answers a validation refusal with the service\'s own message and a 400', async () => {
    const res = await arm(OWNER, { kind: 'schedule', instruction: 'x', schedule: { cron: 'every morning' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Not a cron expression/);
  });

  it('refuses a body that is not JSON', async () => {
    const res = await app.request(`/api/chat/channels/${channelId}/automations`, { method: 'POST', headers: headers(OWNER), body: 'not json' });
    expect(res.status).toBe(400);
  });

  it('refuses to arm one in a chat the user cannot send to', async () => {
    hideChannel();
    expect((await arm(MEMBER, TRIGGER)).status).toBe(403);
    // The owner is never gated.
    expect((await arm(OWNER, TRIGGER)).status).toBe(201);
  });

  // =========================================================================
  // Reading
  // =========================================================================

  it('lists what a chat is waiting for, newest first', async () => {
    await arm(MEMBER, TRIGGER);
    await arm(MEMBER, { kind: 'schedule', instruction: 'Post the digest.', schedule: { runAt: NOW + HOUR } });

    const res = await list(MEMBER);
    expect(res.status).toBe(200);
    const { success, data } = await res.json();
    expect(success).toBe(true);
    expect(data).toHaveLength(2);
    expect(data.map((a: { kind: string }) => a.kind).sort()).toEqual(['schedule', 'trigger']);
  });

  it('refuses to list a chat the user cannot see', async () => {
    await arm(OWNER, TRIGGER);
    hideChannel();
    expect((await list(MEMBER)).status).toBe(403);
    expect((await list(OWNER)).status).toBe(200);
  });

  it('turns an unauthenticated request away', async () => {
    expect((await app.request(`/api/chat/channels/${channelId}/automations`)).status).toBe(401);
  });

  // =========================================================================
  // The counts read — one request for every chat's mark
  // =========================================================================

  describe('GET /chat/automations/counts', () => {
    const counts = (token: string) => app.request('/api/chat/automations/counts', { headers: headers(token) });
    /** A second chat, so the map has to be keyed by room rather than summed. */
    const secondChannel = () => new ChatChannelService(getDb()).createChannel(SERVER_ID, 'other-chat').id;

    it('counts the ARMED automations of each chat, keyed by room', async () => {
      const other = secondChannel();
      await arm(OWNER, TRIGGER);
      await arm(OWNER, { kind: 'schedule', instruction: 'Digest.', schedule: { cron: '0 9 * * *' } });
      await app.request(`/api/chat/channels/${other}/automations`, {
        method: 'POST', headers: headers(OWNER), body: JSON.stringify(TRIGGER),
      });

      const res = await counts(OWNER);
      expect(res.status).toBe(200);
      const { success, data } = await res.json();
      expect(success).toBe(true);
      expect(data).toEqual({ [channelId]: 2, [other]: 1 });
    });

    // A disabled automation waits for nothing, so it is no mark.
    it('leaves a disabled automation out — and the chat with it, once nothing is armed', async () => {
      const id = (await (await arm(OWNER, TRIGGER)).json()).data.id;
      await patch(OWNER, id, { enabled: false });
      expect((await (await counts(OWNER)).json()).data).toEqual({});
    });

    it('answers only for the chats the caller may see', async () => {
      await arm(OWNER, TRIGGER);
      hideChannel();
      expect((await (await counts(MEMBER)).json()).data).toEqual({});
      expect((await (await counts(OWNER)).json()).data).toEqual({ [channelId]: 1 });
    });

    it('turns an unauthenticated request away', async () => {
      expect((await app.request('/api/chat/automations/counts')).status).toBe(401);
    });
  });

  // =========================================================================
  // Changing and cancelling
  // =========================================================================

  it('lets whoever armed it disable it, and re-enable it', async () => {
    const id = (await (await arm(MEMBER, TRIGGER)).json()).data.id;

    const off = await patch(MEMBER, id, { enabled: false });
    expect(off.status).toBe(200);
    expect((await off.json()).data.enabled).toBe(false);
    expect((await (await patch(MEMBER, id, { enabled: true, instruction: 'Just merge it.' })).json()).data).toMatchObject({
      enabled: true,
      instruction: 'Just merge it.',
    });
  });

  it('refuses a change by someone else who does not manage the chat, and allows one by someone who does', async () => {
    const id = (await (await arm(MEMBER, TRIGGER)).json()).data.id;

    expect((await patch(OTHER, id, { enabled: false })).status).toBe(403);
    expect((await remove(OTHER, id)).status).toBe(403);
    expect(automations.get(id)).not.toBeNull();

    // The owner has manage_channel.
    expect((await patch(OWNER, id, { enabled: false })).status).toBe(200);
    expect((await remove(OWNER, id)).status).toBe(200);
    expect(automations.get(id)).toBeNull();
  });

  it('lets whoever armed it cancel it', async () => {
    const id = (await (await arm(MEMBER, TRIGGER)).json()).data.id;
    expect((await remove(MEMBER, id)).status).toBe(200);
    expect(automations.list(channelId)).toEqual([]);
  });

  it('answers 404 for an automation that does not exist', async () => {
    expect((await patch(OWNER, 'cauto_nope', { enabled: false })).status).toBe(404);
    expect((await remove(OWNER, 'cauto_nope')).status).toBe(404);
  });

  it('passes a bad schedule patch back as a 400', async () => {
    const id = (await (await arm(OWNER, { kind: 'schedule', instruction: 'Digest.', schedule: { cron: '0 9 * * *' } })).json()).data.id;
    const res = await patch(OWNER, id, { schedule: { runAt: NOW - HOUR } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/must be in the future/);
  });
});

describe('chat automation routes without the service wired', () => {
  it('says so, rather than pretending the chat has nothing armed', async () => {
    const config = createTestConfig();
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(SERVER_ID);
    const app = createHttpServer({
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
      eventBus: new ServerEventBus(),
    });

    const res = await app.request('/api/chat/channels/ch_1/automations', { headers: headers(OWNER) });
    expect(res.status).toBe(503);
    expect((await app.request('/api/chat/automations/counts', { headers: headers(OWNER) })).status).toBe(503);
    closeDb();
  });
});
