/**
 * Chat automations, WIRED.
 *
 * Every piece of this feature has its own unit tests and they all pass. That
 * proves nothing about whether the running server can reach any of it — a
 * previous ticket in this repo shipped four subsystems that passed every test
 * while being unreachable in production. So this file asserts the JOINS, using
 * the same composition `server.ts` performs:
 *
 *  1. the automations routes are mounted AND handed the service (a route that
 *     answers 503 is mounted but unwired, and that is the failure this catches);
 *  2. (the cloud's `/api/internal/cron-fire` reaching the chat branch:
 *     ee/http/routes/cron-fire.chatAutomations.test.ts, over the same wiring);
 *  3. the trigger watcher is attached to the SAME `ServerEventBus` the rest of
 *     the server emits on: a `job:change` fires an armed trigger, the cause
 *     lands in the room, an unattended turn runs, and a one-shot disarms;
 *  4. a schedule's cloud mirror carries the chat's COMPLETE set — including
 *     after a delete, which is the only way a delete reaches /be at all;
 *  5. the chat's ACTIVITY (the Agent Chat button's count) follows its armed
 *     set: an arm through the route is announced and readable at
 *     `/api/chat/activity`, and a one-shot spent by a real fire goes idle.
 *
 * What it deliberately does NOT do is boot the whole process: the point is the
 * wiring, and the wiring is the composition, not the listener.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { getDb } from './db/index.js';
import type { ServerEventBus } from './events/ServerEventBus.js';
import { ChannelService } from './services/ChannelService.js';
import { ChatChannelService } from './services/ChatChannelService.js';
import { AgentService } from './services/AgentService.js';
import { RoleService } from './services/RoleService.js';
import { ServerSettingsService } from './services/ServerSettingsService.js';
import { ChatAutomationService } from './services/ChatAutomationService.js';
import type { ChatAutomationRunner } from './services/ChatAutomationRunner.js';
import type { ChatTriggerWatcher } from './services/ChatTriggerWatcher.js';
import type { ChatActivityHub } from './assistant/ChatActivityHub.js';
import { chatCronSchedules, groupByChannel } from './services/chatScheduleMirror.js';
import { createHttpServer } from './http/server.js';
import type { AuthService, AuthResult } from './auth/index.js';
import type { Config } from './config.js';
import type { ChatActivity, Job } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from './edition/testing/testEdition.js';
import { wireChatAutomations, WIRING_OWNER, WIRING_SERVER_ID, type ChatAutomationWiring } from './chatAutomations.wiring.testing.js';

const SERVER_ID = WIRING_SERVER_ID;
const OWNER = WIRING_OWNER;
const SERVER_TOKEN = 'wiring-server-token';

function testConfig(): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: SERVER_ID, serverName: 'Wiring', authMode: 'cloud',
    staticToken: null, cloudApiUrl: null, serverToken: SERVER_TOKEN, serverSessionPublicKey: null,
    databasePath: ':memory:', dataDir: './data', apiUrl: null, anthropicApiKey: null, publicUrl: null,
    previewDomain: null, clientUrl: null, previewWidgetJsUrl: null, version: '0.1.0',
    flags: { WORKFLOWS_V1: false }, workflowsServiceAuthToken: null, workflowSecretsAllowlist: [],
  } as Config;
}

function mockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (token !== OWNER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: OWNER, userName: 'Alice', userEmail: 'a@example.com', isOwner: true };
    },
  } as AuthService;
}

const headers = { Authorization: `Bearer ${OWNER}`, 'Content-Type': 'application/json' };

/** A job row, as `job:change` carries it. */
function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job_a',
    serverId: SERVER_ID,
    projectId: 'tank_1',
    agentId: null,
    name: 'Fix login',
    status: 'working',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as Job;
}

describe('chat automations are wired into the running server', () => {
  let db: ReturnType<typeof getDb>;
  let eventBus: ServerEventBus;
  let channelService: ChannelService;
  let chatChannelService: ChatChannelService;
  let automations: ChatAutomationService;
  let channelId: string;
  /** The chat's posted messages, as the real `postSystemMessage` would write them. */
  let posted: Array<{ channelId: string; content: string }>;
  /** Every unattended turn the runner asked for. */
  let turns: Array<{ channelId: string; text: string; actor: { userId: string; userName: string } }>;
  let busyChannels: Set<string>;
  let runner: ChatAutomationRunner;
  let watcher: ChatTriggerWatcher;
  /** What the cloud cron mirror was handed, in order. */
  let synced: Array<{ owner: unknown; workflowVersion: number; schedules: unknown[] }>;
  let chatActivity: ChatActivityHub;
  /** What the hub handed the socket layer (`chat:activity`), in order. */
  let announced: Array<[string, ChatActivity]>;

  let wiring: ChatAutomationWiring;
  beforeEach(() => {
    wiring = wireChatAutomations();
    ({ db, eventBus, channelService, chatChannelService, automations, channelId, posted, turns, busyChannels, runner, watcher, synced, chatActivity, announced } = wiring);
  });

  afterEach(() => {
    wiring.dispose();
  });

  const httpServer = (opts: { withService?: boolean } = { withService: true }) => createHttpServer({
    canonicalTaskApi: unconfiguredTaskStore(),
    config: testConfig(),
    startTime: new Date(),
    db,
    auth: mockAuth(),
    channelService,
    agentService: new AgentService(db, channelService),
    serverSettingsService: new ServerSettingsService(db),
    chatChannelService,
    roleService: new RoleService(db),
    eventBus,
    ...(opts.withService === false ? {} : { chatAutomationService: automations, chatActivity }),
  });

  // =========================================================================
  // 1. The automations routes answer — mounted AND handed the service.
  // =========================================================================

  it('mounts the automations routes and hands them the service', async () => {
    const app = httpServer();

    const res = await app.request(`/api/chat/channels/${channelId}/automations`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: [] });

    // A route that exists but was never given the service answers 503 — which
    // is exactly the "built but unreachable" failure this test is here for, so
    // assert the two are distinguishable rather than trusting the 200 above.
    const unwired = await httpServer({ withService: false })
      .request(`/api/chat/channels/${channelId}/automations`, { headers });
    expect(unwired.status).toBe(503);

    // …and a path the router does not know is a bare 404, not a route answer.
    const missing = await app.request(`/api/chat/channels/${channelId}/nosuchthing`, { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ success: false, error: 'Not found' });
  });

  it('arms an automation through the route and reads it back from the service', async () => {
    const app = httpServer();
    const res = await app.request(`/api/chat/channels/${channelId}/automations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        kind: 'trigger',
        instruction: 'Merge it, then deploy to staging.',
        trigger: { event: 'job.finished', scope: { jobId: 'job_a' } },
      }),
    });
    expect(res.status).toBe(201);
    expect(automations.list(channelId)).toHaveLength(1);
  });

  // =========================================================================
  // 3. The trigger watcher is attached to the real bus.
  // =========================================================================

  it('fires an armed trigger from a job:change on the server\'s own event bus', async () => {
    const automation = automations.create(
      {
        kind: 'trigger',
        channelId,
        instruction: 'Merge it, then deploy to staging.',
        trigger: { event: 'job.finished', scope: { jobId: 'job_a' } },
      },
      { userId: OWNER, userName: 'Alice' },
    );

    // Not a finish — nothing fires.
    eventBus.emit('job:change', jobRow({ status: 'working' }), 'updated');
    expect(turns).toHaveLength(0);

    eventBus.emit('job:change', jobRow({ status: 'completed' }), 'updated');

    await vi.waitFor(() => expect(turns).toHaveLength(1));
    expect(posted[0].content).toContain('job_a');
    expect(turns[0]).toMatchObject({ channelId, actor: { userId: OWNER, userName: 'Alice' } });
    expect(turns[0].text).toContain('Merge it, then deploy to staging.');

    // A one-shot disarms itself the moment it fires.
    await vi.waitFor(() => expect(automations.get(automation.id)?.enabled).toBe(false));
  });

  it('stops listening once the watcher is stopped (shutdown)', () => {
    automations.create(
      {
        kind: 'trigger',
        channelId,
        instruction: 'Do the thing.',
        trigger: { event: 'job.finished', scope: { jobId: 'job_a' } },
      },
      { userId: OWNER, userName: 'Alice' },
    );
    watcher.stop();
    eventBus.emit('job:change', jobRow({ status: 'completed' }), 'updated');
    expect(turns).toHaveLength(0);
  });

  // =========================================================================
  // 4. The cloud mirror carries the chat's COMPLETE set.
  // =========================================================================

  it('pushes every armed schedule of the chat on every schedule change, including a delete', () => {
    const first = automations.create(
      { kind: 'schedule', channelId, instruction: 'Digest.', schedule: { cron: '0 9 * * *', timezone: 'UTC' } },
      { userId: OWNER, userName: 'Alice' },
    );
    expect(synced).toHaveLength(1);
    expect(synced[0]).toMatchObject({ owner: { kind: 'chat', channelId }, workflowVersion: 0 });
    expect(synced[0].schedules).toEqual([
      { triggerNodeId: first.id, schedule: '0 9 * * *', timezone: 'UTC' },
    ]);

    const runAt = Date.now() + 3_600_000;
    const second = automations.create(
      { kind: 'schedule', channelId, instruction: 'Once.', schedule: { runAt } },
      { userId: OWNER, userName: 'Alice' },
    );
    expect(synced).toHaveLength(2);
    expect(synced[1].schedules).toHaveLength(2);
    expect(synced[1].schedules).toContainEqual({
      triggerNodeId: second.id, runAt: new Date(runAt).toISOString(), oneShot: true,
    });

    // A delete has nothing of its own to push — the whole remaining set IS the
    // delete, because /be replaces an owner's rows.
    automations.delete(second.id);
    expect(synced).toHaveLength(3);
    expect(synced[2].schedules).toEqual([
      { triggerNodeId: first.id, schedule: '0 9 * * *', timezone: 'UTC' },
    ]);

    // A trigger is not a schedule and never reaches the cloud.
    automations.create(
      { kind: 'trigger', channelId, instruction: 'x', trigger: { event: 'job.finished', scope: { jobId: 'j' } } },
      { userId: OWNER, userName: 'Alice' },
    );
    expect(synced).toHaveLength(3);
  });

  it('re-mirrors every chat on boot, grouped by channel', () => {
    const other = chatChannelService.createChannel(SERVER_ID, 'second-chat').id;
    automations.create(
      { kind: 'schedule', channelId, instruction: 'A.', schedule: { cron: '0 9 * * *' } },
      { userId: OWNER, userName: 'Alice' },
    );
    automations.create(
      { kind: 'schedule', channelId: other, instruction: 'B.', schedule: { cron: '0 10 * * *' } },
      { userId: OWNER, userName: 'Alice' },
    );
    synced = [];

    // The boot pass, as server.ts performs it.
    const armed = automations.listForServer(SERVER_ID, { kind: 'schedule', enabled: true });
    for (const [id, list] of groupByChannel(armed)) {
      synced.push({ owner: { kind: 'chat', channelId: id }, workflowVersion: 0, schedules: chatCronSchedules(list) });
    }

    expect(synced).toHaveLength(2);
    expect(synced.map((s) => (s.owner as { channelId: string }).channelId).sort())
      .toEqual([channelId, other].sort());
    expect(synced.every((s) => s.schedules.length === 1)).toBe(true);
  });

  // =========================================================================
  // 5. The chat's activity follows its armed set.
  // =========================================================================

  it('announces an arm through the route, serves it at /api/chat/activity, and goes idle when a one-shot is spent', async () => {
    const app = httpServer();
    const res = await app.request(`/api/chat/channels/${channelId}/automations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ kind: 'trigger', instruction: 'Merge it.', trigger: { event: 'job.finished', scope: { jobId: 'job_a' } } }),
    });
    expect(res.status).toBe(201);
    expect(announced).toEqual([[channelId, { working: false, armed: 1 }]]);

    const read = await app.request('/api/chat/activity', { headers });
    expect(await read.json()).toEqual({ success: true, data: { [channelId]: { working: false, armed: 1 } } });

    // The trigger fires off the server's own bus and, being a one-shot, disarms.
    eventBus.emit('job:change', jobRow({ status: 'working' }), 'updated');
    eventBus.emit('job:change', jobRow({ status: 'completed' }), 'updated');
    await vi.waitFor(() => expect(turns).toHaveLength(1));
    await vi.waitFor(() => expect(announced.at(-1)).toEqual([channelId, { working: false, armed: 0 }]));
    expect(await (await app.request('/api/chat/activity', { headers })).json()).toEqual({ success: true, data: {} });
  });
});
